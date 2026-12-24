# Insecure on purpose: each line after an "expect-next" marker must be reported with that rule.
import os, subprocess, hashlib, random, requests, jwt
from flask import Flask, request

# expect-next: code-eval
value = eval(request.args.get("expr"))
# expect-next: command-concat
os.system("tar czf backup.tgz " + request.args["dir"])
# expect-next: command-concat
subprocess.run(f"convert {name} out.png", shell=True)
# expect-next: sql-concat
cursor.execute("SELECT * FROM users WHERE name = '%s'" % name)
# expect-next: sql-concat
cursor.execute(f"UPDATE accounts SET balance = {amount} WHERE id = {uid}")
# expect-next: weak-password-hash
digest = hashlib.md5(password.encode()).hexdigest()
# expect-next: tls-verification-off
requests.get(url, verify=False)
# expect-next: jwt-unverified
claims = jwt.decode(token, options={"verify_signature": False})
# expect-next: insecure-random-token
session_token = "".join(random.choice(letters) for _ in range(32))
# expect-next: path-from-request
data = open(os.path.join(BASE, request.args["name"])).read()
# expect-next: cors-any-origin-credentials
CORS(app, origins="*", supports_credentials=True)
# expect-next: cookie-flags-off
SESSION_COOKIE_SECURE = False
