// Insecure on purpose: each line after an "expect-next" marker must be reported with that rule.
const express = require('express');
const { exec } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const app = express();

// expect-next: code-eval
app.post('/calc', (req, res) => res.send(String(eval(req.body.expr))));
// expect-next: code-eval
const fn = new Function('a', req.body.code);
// expect-next: command-concat
exec('git log ' + req.query.branch, () => {});
// expect-next: command-concat
exec(`ping -c 1 ${req.query.host}`);
// expect-next: sql-concat
db.query("SELECT * FROM users WHERE name = '" + req.query.name + "'");
// expect-next: sql-concat
db.query(`DELETE FROM orders WHERE id = ${req.params.id}`);
// expect-next: weak-password-hash
const stored = crypto.createHash('md5').update(password).digest('hex');
// expect-next: tls-verification-off
const agent = new https.Agent({ rejectUnauthorized: false });
// expect-next: jwt-unverified
jwt.verify(token, key, { algorithms: ['none'] });
// expect-next: insecure-random-token
const resetToken = Math.random().toString(36).slice(2);
// expect-next: path-from-request
app.get('/file', (req, res) => res.sendFile(path.join(__dirname, req.query.name)));
// expect-next: path-from-request
fs.readFile('/srv/uploads/' + req.params.file, () => {});
// expect-next: cors-any-origin-credentials
app.use(cors({ origin: '*',
  credentials: true }));
// expect-next: cookie-flags-off
res.cookie('session', id, { httpOnly: false });
