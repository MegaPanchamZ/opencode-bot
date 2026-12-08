"""The sole sandbox entry point. Its filesystem and processes are disposable."""
import base64
import json
import os
import re
import sys

payload = json.loads(sys.stdin.buffer.read(12 * 1024 * 1024 + 1))
for item in payload.get("files", []):
    name = item["name"]
    if not re.fullmatch(r"\d+-[a-zA-Z0-9_.-]+", name):
        raise ValueError("Invalid filename")
    with open(name, "xb") as target:
        target.write(base64.b64decode(item["base64"], validate=True))
os.execv("/bin/bash", ["bash", "--noprofile", "--norc", "-c", payload["code"]])
