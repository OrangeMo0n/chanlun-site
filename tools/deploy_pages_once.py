"""一次性脚本：把 web/ 目录部署到 Cloudflare Pages（项目 chan）。

用 Pages「Create deployment」API 的 manifest 模式：
  POST /accounts/{acc}/pages/projects/{project}/deployments
  form 字段 manifest = {相对路径: md5}，每个文件以其 md5 为 part 名上传。
"""
import hashlib
import json
import sys
import time
import urllib.request
import uuid
from pathlib import Path

WEB = Path("chanlun-site/web")
TOKEN = sys.argv[1]
ACC = json.loads(Path("chanlun-site/pipeline/r2_credentials.local.json").read_text())["account"]
PROJECT = "chan"

files = {}
for p in sorted(WEB.rglob("*")):
    if p.is_file():
        rel = p.relative_to(WEB).as_posix()
        files[rel] = hashlib.md5(p.read_bytes()).hexdigest()

print(f"待部署 {len(files)} 个文件")

boundary = uuid.uuid4().hex
parts = []
parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"manifest\"\r\n\r\n{json.dumps(files)}\r\n".encode())
for rel, h in files.items():
    data = (WEB / rel).read_bytes()
    parts.append(
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"{h}\"; filename=\"{rel}\"\r\n"
        f"Content-Type: application/octet-stream\r\n\r\n".encode() + data + b"\r\n")
parts.append(f"--{boundary}--\r\n".encode())
body = b"".join(parts)

req = urllib.request.Request(
    f"https://api.cloudflare.com/client/v4/accounts/{ACC}/pages/projects/{PROJECT}/deployments",
    data=body, method="POST",
    headers={
        "Authorization": f"Bearer {TOKEN}",
        "Content-Type": f"multipart/form-data; boundary={boundary}",
    })
with urllib.request.urlopen(req, timeout=120) as r:
    res = json.loads(r.read())

if not res.get("success"):
    print("部署失败:", json.dumps(res.get("errors"), ensure_ascii=False))
    sys.exit(1)

d = res["result"]
did = d["id"]
print("deployment id:", did, "| url:", d.get("url"))

# 轮询状态
for _ in range(30):
    time.sleep(4)
    q = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{ACC}/pages/projects/{PROJECT}/deployments/{did}",
        headers={"Authorization": f"Bearer {TOKEN}"})
    with urllib.request.urlopen(q, timeout=60) as r:
        st = json.loads(r.read())["result"]
    s = st.get("latest_stage", {}).get("name"), st.get("latest_stage", {}).get("status")
    print(" ", *s)
    if s == ("deploy", "success"):
        print("✓ 部署成功")
        sys.exit(0)
    if s[1] == "failure":
        print("✗ 部署失败")
        sys.exit(1)
print("超时未确认")
