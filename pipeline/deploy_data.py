"""把 data/out 上传到 Cloudflare R2（S3 API），供 chan.flowale.com 前端拉取。

为什么走 R2 而不是塞进 Pages：
    全市场 5 个周期约 5.2 万个文件、1.1 GB，超过 Pages 单次部署
    2 万文件的硬上限。R2 免费层 10 GB 存储 / 100 万次写 / 1000 万次读，
    出口流量免费，量级完全落在免费层内。

凭证两条路（选其一）：
    1) --token <CF_API_TOKEN>
       用 Cloudflare REST API 换取 R2 临时 S3 凭证
       （POST /accounts/{id}/r2/temp-access-credentials）。
       该接口要求账号下已存在一个 R2 API token 作为 parent；
       如果没有，接口会明确报错，此时走第 2 条。
    2) --ak <ACCESS_KEY_ID> --sk <SECRET_ACCESS_KEY>
       dashboard 里 R2 -> Manage R2 API Tokens 创建的 Object Read & Write token。

增量策略：
    本地 data/logs/r2_state.json 记录每个文件的 (mtime_ns, size)。
    未变化的文件直接跳过（停牌股天然不传）。--full 强制全量。
    注意：每日采集后几乎所有活跃股的 kline/chan 文件 mtime 都会变，
    所以"增量"省的主要是停牌股，别指望它省太多。

关键约束（都是踩过的坑）：
    - 绝不设置 Content-Encoding。.cb.gz 是内容层面的 gzip，
      前端 decode.js 自己解压；HTTP 层再声明 gzip 会导致双重解压报错。
    - Cache-Control: max-age=3600。文件每天变，1 小时陈旧窗口
      对教学站可接受；R2 egress 免费，不怕多拉。

用法：
    python -m pipeline.deploy_data --token <CF_API_TOKEN>
    python -m pipeline.deploy_data --ak <ID> --sk <SECRET>
    python -m pipeline.deploy_data --ak <ID> --sk <SECRET> --full   # 强制全量
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

# 本机沙箱带 http_proxy=127.0.0.1:xxxx 环境变量，实测会把 pip 与
# boto3 对外请求全部挂死（SIGTERM）。R2 endpoint 直连可达，强制清掉。
for _k in [k for k in os.environ if k.lower().endswith("_proxy")]:
    del os.environ[_k]

from pipeline.config import OUT_DIR, ROOT

BUCKET = "chan-data"
STATE_FILE = ROOT / "data" / "logs" / "r2_state.json"
CRED_FILE = ROOT / "pipeline" / "r2_credentials.local.json"
PUBLIC_TYPES = {".json": "application/json", ".html": "text/html; charset=utf-8"}
CACHE_CONTROL = "max-age=3600"
WORKERS = 20

# ── 写熔断 ────────────────────────────────────────────────────────────
# R2 免费额度 100 万次写/月。唯一写者就是本脚本，所以熔断在脚本内实现：
# 上传前先查当月实际写次数，超线直接拒绝（不是 Cloudflare 的功能，
# Cloudflare 只有邮件告警，没有「超限自动停」——2026-11 核实）。
WRITE_LIMIT = 600_000  # 60% 线；正常周同步 ~23 万/月，不会误伤


def graphql_class_a_writes(token: str, account_id: str) -> int | None:
    """GraphQL 查当月 R2 Class A 写次数。token 无 Analytics 权限返回 None。"""
    import calendar
    now = time.gmtime()
    month_start = f"{now.tm_year}-{now.tm_mon:02d}-01T00:00:00Z"
    q = """
    query($tag: String!, $since: Time!) {
      viewer {
        accounts(filter: {accountTag: $tag}) {
          r2OperationsAdaptiveGroups(
            limit: 10000,
            filter: {
              datetime_geq: $since,
              actionType_in: ["PutObject","CopyObject","PutBucket","ListBuckets",
                "ListObjects","CreateMultipartUpload","UploadPart",
                "CompleteMultipartUpload","ListMultipartUploads","ListParts",
                "UploadPartCopy","PutBucketCors","PutBucketEncryption",
                "PutBucketLifecycleConfiguration","LifecycleStorageTierTransition"]
            }
          ) {
            sum { requests }
          }
        }
      }
    }"""
    body = json.dumps({
        "query": q,
        "variables": {"tag": account_id, "since": month_start},
    }).encode()
    req = urllib.request.Request(
        "https://api.cloudflare.com/client/v4/graphql",
        data=body,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            out = json.load(r)
        groups = (out["data"]["viewer"]["accounts"][0]
                  ["r2OperationsAdaptiveGroups"])
        return sum(g["sum"]["requests"] or 0 for g in groups)
    except Exception:  # noqa: BLE001 —— token 没开 Analytics / 接口变动
        return None


def local_write_estimate(state: dict) -> int:
    """GraphQL 不可用时的降级：按日账本取近 30 天滚动和（≈R2 计费周期）。

    账本键 writesByDay = {"2026-11-09": 52210, ...}；旧版按自然月的
    writeCount 迁移到当前计费周期起点 2026-11-09。
    """
    wb = state.get("writesByDay")
    if wb is None:
        old = int(state.get("writeCount", 0))
        if old:
            wb = {"2026-11-09": old}  # R2 现行计费周期起点
            state["writesByDay"] = wb
        else:
            return 0
    cutoff = _days_ago_tag(30)
    return sum(v for k, v in wb.items() if k >= cutoff)


def _today_tag() -> str:
    return time.strftime("%Y-%m-%d")


def _days_ago_tag(n: int) -> str:
    t = time.time() - n * 86400
    return time.strftime("%Y-%m-%d", time.gmtime(t + 8 * 3600))  # 按东八区切日


def record_writes(state: dict, n: int, calibrated_used: int | None = None) -> None:
    """记账：成功上传 n 次写；若拿到 GraphQL 实测值，把账本与实测的差校准进今天。"""
    wb = state.setdefault("writesByDay", {})
    today = _today_tag()
    if calibrated_used is not None:
        cutoff = _days_ago_tag(30)
        local = sum(v for k, v in wb.items() if k >= cutoff)
        diff = calibrated_used - local
        if abs(diff) > 100:
            wb[today] = wb.get(today, 0) + diff
            log(f"  写账本校准：本地 {local:,} → 实测 {calibrated_used:,}（差 {diff:+,} 记入今日）")
        return
    wb[today] = wb.get(today, 0) + n
    # 只保留近 30 天，防无限膨胀
    cutoff = _days_ago_tag(30)
    for k in [k for k in wb if k < cutoff]:
        del wb[k]


def check_write_budget(token: str | None, account_id: str, state: dict,
                       planned: int) -> str:
    """返回本次上传将使用的写次数配额说明；超线抛 SystemExit。"""
    used = None
    if token and account_id:
        used = graphql_class_a_writes(token, account_id)
    if used is not None:
        record_writes(state, 0, calibrated_used=used)  # 账本对齐 R2 实测
        src = "GraphQL 实测"
    else:
        used = local_write_estimate(state)
        src = "本地账本（近30天，GraphQL 不可用）"
    after = used + planned
    line = f"R2 写次数（计费周期口径）：已用 {used:,}（{src}）+ 本次计划 {planned:,} = {after:,} / {WRITE_LIMIT:,} 熔断线"
    log(line)
    if after > WRITE_LIMIT:
        raise SystemExit(
            f"✗ 写熔断触发：{after:,} 超过 {WRITE_LIMIT:,}。\n"
            f"  → 拒绝上传。检查是否有脚本 bug 导致重复上传，\n"
            f"    或把同步频率进一步降低（改 --force 可强行越过熔断，不建议）。"
        )
    return line


def log(msg: str) -> None:
    print(msg, flush=True)


def account_id_from_token(token: str) -> str:
    req = urllib.request.Request(
        "https://api.cloudflare.com/client/v4/user/tokens/verify",
        headers={"Authorization": f"Bearer {token}"},
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        body = json.load(r)
    if not body.get("success"):
        raise SystemExit(f"token 校验失败：{body.get('errors')}")
    return body["result"]["account_id"] if "account_id" in body.get("result", {}) else ""


def list_accounts(token: str) -> list[dict]:
    req = urllib.request.Request(
        "https://api.cloudflare.com/client/v4/accounts",
        headers={"Authorization": f"Bearer {token}"},
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        body = json.load(r)
    if not body.get("success"):
        raise SystemExit(f"读取账号失败：{body.get('errors')}")
    return body["result"]


def temp_credentials(token: str, account_id: str, ttl: int = 3600) -> dict:
    """换取 R2 临时 S3 凭证。要求账号已有 parent R2 API token。"""
    url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/r2/temp-access-credentials"
    req = urllib.request.Request(
        url,
        data=json.dumps({"bucket": BUCKET, "ttlSeconds": ttl}).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            body = json.load(r)
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        raise SystemExit(
            f"temp-access-credentials 失败（HTTP {e.code}）：{detail}\n"
            f"  → 该接口要求账号下已存在 R2 API token。请去 dashboard:\n"
            f"    R2 -> Manage R2 API Tokens -> Create API Token (Object Read & Write, 仅 {BUCKET})\n"
            f"    然后改用 --ak/--sk 传入。"
        )
    if not body.get("success"):
        raise SystemExit(f"temp-access-credentials 失败：{body.get('errors')}")
    return body["result"]


def collect_files() -> list[Path]:
    """需要上传的文件：out 目录下全部（web 前端不在其中）。"""
    files = sorted(p for p in OUT_DIR.rglob("*") if p.is_file())
    if not files:
        raise SystemExit(f"OUT_DIR 为空：{OUT_DIR}")
    return files


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--token", help="Cloudflare API token（自动换临时 S3 凭证）")
    ap.add_argument("--ak", help="R2 S3 Access Key ID")
    ap.add_argument("--sk", help="R2 S3 Secret Access Key")
    ap.add_argument("--account", help="账号 ID（--ak 模式必需，用于拼 S3 endpoint）")
    ap.add_argument("--cred", help="凭证文件路径（默认 pipeline/r2_credentials.local.json）")
    ap.add_argument("--full", action="store_true", help="忽略增量状态，全量上传")
    ap.add_argument("--workers", type=int, default=WORKERS)
    ap.add_argument("--force", action="store_true", help="越过写熔断（不建议）")
    ap.add_argument("--dry-run", action="store_true",
                    help="只统计待上传文件与写预算，不实际上传（开发验证用）")
    args = ap.parse_args()

    import boto3
    from botocore.config import Config

    cred_path = Path(args.cred) if args.cred else CRED_FILE
    if args.token:
        accounts = list_accounts(args.token)
        if len(accounts) != 1:
            raise SystemExit(f"token 可见 {len(accounts)} 个账号，需要恰好 1 个：{[a['name'] for a in accounts]}")
        account_id = accounts[0]["id"]
        log(f"账号：{accounts[0]['name']} ({account_id})")
        cred = temp_credentials(args.token, account_id)
        ak, sk = cred["accessKeyId"], cred["secretAccessKey"]
        session_token = cred.get("sessionToken")
        log(f"临时 S3 凭证已获取（有效期 {cred.get('expiration', '?')}）")
    elif not (args.ak and args.sk) and cred_path.exists():
        # 默认凭证文件：pipeline/r2_credentials.local.json（不入库）
        cred = json.loads(cred_path.read_text(encoding="utf-8"))
        ak, sk = cred["ak"], cred["sk"]
        session_token = None
        account_id = cred.get("account") or args.account
        log(f"凭证来自 {cred_path.name}")
    elif args.ak and args.sk:
        ak, sk, session_token = args.ak, args.sk, None
        account_id = args.account
        if not account_id:
            raise SystemExit("--ak 模式需要 --account <账号ID>（拼 S3 endpoint 用）")
    else:
        raise SystemExit(f"需要 --token 或 --ak/--sk，或凭证文件 {CRED_FILE}")

    # endpoint：S3 API 域名需要 account_id；--ak 模式下从 env 或让用户传 --account
    cfg = Config(
        retries={"max_attempts": 5, "mode": "standard"},
        s3={"addressing_style": "path"},
    )
    client_kwargs = {"aws_access_key_id": ak, "aws_secret_access_key": sk, "config": cfg}
    if session_token:
        client_kwargs["aws_session_token"] = session_token
    if account_id:
        client_kwargs["endpoint_url"] = f"https://{account_id}.r2.cloudflarestorage.com"
    s3 = boto3.client("s3", **client_kwargs)

    # 连通性 + bucket 存在性检查
    try:
        s3.head_bucket(Bucket=BUCKET)
    except Exception as e:  # noqa: BLE001
        raise SystemExit(
            f"无法访问 bucket {BUCKET}：{type(e).__name__}: {e}\n"
            f"  → 先创建：npx wrangler r2 bucket create {BUCKET}"
        )
    log(f"bucket {BUCKET} 可达")

    files = collect_files()
    state: dict = {}
    if STATE_FILE.exists() and not args.full:
        state = json.loads(STATE_FILE.read_text(encoding="utf-8"))

    todo: list[tuple[Path, str]] = []
    total_bytes = 0
    for p in files:
        rel = p.relative_to(OUT_DIR).as_posix()
        st = p.stat()
        sig = [st.st_mtime_ns, st.st_size]
        if state.get(rel) == sig:
            continue
        todo.append((p, rel))
        total_bytes += st.st_size
    log(f"待上传 {len(todo)} / {len(files)} 个文件（跳过 {len(files)-len(todo)}），{total_bytes/1e6:.1f} MB")

    if not todo:
        log("无变化，完成")
        return

    if not args.force:
        check_write_budget(args.token, account_id, state, len(todo))

    if args.dry_run:
        log(f"[dry-run] 共 {len(todo)} 个文件待上传，{total_bytes/1e6:.1f} MB，"
            f"写次数 {len(todo):,}。未上传任何内容。")
        return

    done = fail = 0
    uploaded_bytes = 0
    t0 = time.time()

    def upload(p: Path, rel: str) -> tuple[Path, str]:
        extra = {"CacheControl": CACHE_CONTROL}
        ct = PUBLIC_TYPES.get(p.suffix.lower())
        if ct:
            extra["ContentType"] = ct
        # R2 突发并发会回 503 ServiceUnavailable（Reduce your concurrent
        # request rate），指数退避重试几次即可消化
        for attempt in range(5):
            try:
                s3.upload_file(str(p), BUCKET, rel, ExtraArgs=extra)
                return p, rel
            except Exception as e:  # noqa: BLE001
                if attempt == 4:
                    raise
                wait = 2 ** attempt
                time.sleep(wait)
                last_err = str(e)
        return p, rel

    with ThreadPoolExecutor(args.workers) as ex:
        futs = [ex.submit(upload, p, rel) for p, rel in todo]
        for f in as_completed(futs):
            p, rel = f.result()
            st = p.stat()
            state[rel] = [st.st_mtime_ns, st.st_size]
            done += 1
            uploaded_bytes += st.st_size
            if done % 2000 == 0:
                el = time.time() - t0
                log(f"  {done}/{len(todo)}  {uploaded_bytes/1e6:.0f} MB  {el:.0f}s ({done/el:.0f}/s)")
            if f.exception():
                fail += 1
                log(f"  FAIL {rel}: {f.exception()}")

    if fail:
        log(f"\n✗ {fail} 个失败，状态不落盘（下次重跑会重试全部变化文件）")
        sys.exit(1)

    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    record_writes(state, done)
    STATE_FILE.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    el = time.time() - t0
    log(f"✓ 上传 {done} 个文件 {uploaded_bytes/1e6:.1f} MB，{el:.0f}s（{done/el:.0f}/s）")


if __name__ == "__main__":
    main()
