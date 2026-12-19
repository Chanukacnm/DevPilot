// The safe forms of the same operations: nothing here may be reported.
const transport = nodemailer.createTransport({ host: 'smtp.example.com', secure: false });
const { execFile } = require('child_process');
execFile('git', ['log', branch]);
const re = /a+/; re.exec('a' + suffix);
const result = eval('2 + 2');
const add = new Function('a', 'b', 'return a + b');
db.query('SELECT * FROM users WHERE name = ?', [name]);
db.query("SELECT id FROM users");
const etag = crypto.createHash('md5').update(body).digest('hex');
const agent = new https.Agent({ rejectUnauthorized: true });
jwt.verify(token, key, { algorithms: ['RS256'] });
const token = crypto.randomBytes(32).toString('hex');
const jitter = Math.random() * 100;
app.get('/file', (req, res) => res.sendFile(req.params.name, { root: '/srv/public' }));
fs.readFile(path.join(base, path.basename(req.params.file)), () => {});
app.use(cors({ origin: 'https://app.example.com', credentials: true }));
// eval(userInput) inside a comment
const reply = client.eval(script);
res.cookie('session', id, { httpOnly: true, secure: true });
