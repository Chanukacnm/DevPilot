// Project classification: greenfield or existing, the kinds of project with their evidence, and the data, sign-in and CI
// found. Each fixture is a list of files with their text; nothing else is looked at.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeProject } from './helpers.mjs';
import { PROJECT_KINDS, classificationText, classifyProject, dependenciesOf, deploymentDetails } from '../src/lib/classify.mjs';
import { debtMarks } from '../src/lib/knowledge.mjs';

const pkg = (o) => JSON.stringify(o);
const FIXTURES = {
  'single-page frontend': { files: { 'package.json': pkg({ name: 'web', private: true, dependencies: { react: '18', 'react-dom': '18' }, devDependencies: { vite: '5' } }), 'src/App.tsx': 'x', 'src/main.tsx': 'x', 'index.html': '<div></div>' }, kinds: ['frontend'] },
  'backend API': { files: { 'package.json': pkg({ name: 'api', private: true, dependencies: { express: '4', pg: '8', jsonwebtoken: '9' } }), 'src/routes/orders.js': 'x', 'src/server.js': 'x' }, kinds: ['backend', 'api'], database: ['PostgreSQL'], auth: ['JWT'] },
  'full-stack meta framework': { files: { 'package.json': pkg({ name: 'shop', private: true, dependencies: { next: '14', react: '18', 'next-auth': '4', '@prisma/client': '5' } }), 'app/page.tsx': 'x', 'app/api/orders/route.ts': 'x', 'prisma/schema.prisma': 'datasource db {\n  provider = "postgresql"\n}\n' }, kinds: ['frontend', 'full-stack'], database: ['Prisma', 'PostgreSQL'], auth: ['Auth.js'] },
  'mobile app': { files: { 'package.json': pkg({ name: 'app', private: true, dependencies: { 'react-native': '0.74', react: '18' } }), 'App.tsx': 'x', 'ios/App.xcodeproj/project.pbxproj': 'x' }, kinds: ['frontend', 'mobile'] },
  'flutter app': { files: { 'pubspec.yaml': 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n', 'lib/main.dart': 'void main() {}' }, kinds: ['mobile'] },
  'desktop app': { files: { 'package.json': pkg({ name: 'desk', private: true, main: 'main.js', dependencies: { electron: '30' } }), 'main.js': 'x' }, kinds: ['desktop'] },
  'WPF desktop app': { files: { 'Desk/Desk.csproj': '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <OutputType>WinExe</OutputType>\n    <UseWPF>true</UseWPF>\n  </PropertyGroup>\n</Project>\n', 'Desk/MainWindow.xaml.cs': 'x' }, kinds: ['desktop'] },
  'library': { files: { 'package.json': pkg({ name: 'left-pad-x', version: '1.0.0', exports: './index.js', types: './index.d.ts' }), 'index.js': 'export {}' }, kinds: ['library'] },
  'command-line tool': { files: { 'package.json': pkg({ name: 'tool', bin: { tool: 'bin/tool.js' }, dependencies: { commander: '12' } }), 'bin/tool.js': 'x' }, kinds: ['cli'] },
  'microservices': { files: { 'services/orders/Dockerfile': 'FROM node:20\n', 'services/orders/index.js': 'x', 'services/billing/Dockerfile': 'FROM python:3.12\n', 'services/billing/app.py': 'x', 'docker-compose.yml': 'services:\n  orders:\n    build: ./services/orders\n  billing:\n    build: ./services/billing\n  db:\n    image: postgres:16\n' }, kinds: ['microservices'], database: ['PostgreSQL'] },
  'monorepo': { files: { 'package.json': pkg({ name: 'root', private: true, workspaces: ['packages/*'] }), 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n', 'packages/a/package.json': pkg({ name: 'a' }), 'packages/b/package.json': pkg({ name: 'b' }), 'packages/a/index.js': 'x' }, kinds: ['monorepo'] },
  'Python API': { files: { 'pyproject.toml': '[project]\nname = "svc"\ndependencies = [\n  "fastapi>=0.110",\n  "sqlalchemy>=2",\n  "pyjwt",\n]\n', 'app/main.py': 'x', 'app/routes/users.py': 'x' }, kinds: ['backend', 'api'], database: ['SQLAlchemy'], auth: ['JWT'] },
  'ASP.NET Core service': { files: { 'Api/Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web">\n  <ItemGroup>\n    <PackageReference Include="Microsoft.EntityFrameworkCore.SqlServer" Version="8.0.0" />\n    <PackageReference Include="Microsoft.AspNetCore.Authentication.JwtBearer" Version="8.0.0" />\n  </ItemGroup>\n</Project>\n', 'Api/Program.cs': 'x', '.github/workflows/ci.yml': 'jobs:\n  build:\n    runs-on: ubuntu-latest\n' }, kinds: ['backend', 'api'], database: ['SQL Server'], auth: ['ASP.NET Core authentication'], ci: ['GitHub Actions'] },
  'Go command': { files: { 'go.mod': 'module example.com/tool\n\nrequire (\n\tgithub.com/spf13/cobra v1.8.0\n)\n', 'cmd/tool/main.go': 'package main' }, kinds: ['cli'] },
};

test('each fixture is classified with the kinds it has, and every kind names its evidence', () => {
  for (const [name, fx] of Object.entries(FIXTURES)) {
    const c = classifyProject(Object.keys(fx.files), (f) => fx.files[f] ?? null);
    assert.deepEqual(c.kinds.map((k) => k.kind), fx.kinds, name); assert.equal(c.status, 'existing', name);
    for (const k of c.kinds) { assert.ok(PROJECT_KINDS.includes(k.kind)); assert.ok(k.evidence.length && k.evidence.every((e) => typeof e === 'string' && e.length > 5), `${name}: ${k.kind} has evidence`); }
    for (const x of fx.database ?? []) assert.ok(c.database.some((y) => y.name === x && y.evidence.length), `${name}: database ${x}`);
    for (const x of fx.auth ?? []) assert.ok(c.auth.some((y) => y.name === x && y.evidence.length), `${name}: auth ${x}`);
    assert.deepEqual(c.ci.map((x) => x.provider), fx.ci ?? [], `${name}: CI`);
    if (!fx.database) assert.deepEqual(c.database, [], `${name}: no database is claimed without evidence`);
    if (!fx.auth) assert.deepEqual(c.auth, [], `${name}: no sign-in is claimed without evidence`);
  }
  // The evidence is concrete: the manifest and the dependency, or the file.
  const api = classifyProject(Object.keys(FIXTURES['backend API'].files), (f) => FIXTURES['backend API'].files[f]);
  assert.deepEqual(api.kinds.find((k) => k.kind === 'backend').evidence, ['package.json depends on express']); assert.match(classificationText(api), /Database: PostgreSQL \(package\.json depends on pg\)/);
});

test('greenfield, an empty folder and unreadable manifests are reported honestly', () => {
  const g = classifyProject(['README.md', 'docs/idea.md'], () => null); assert.equal(g.status, 'greenfield'); assert.deepEqual(g.kinds, []); assert.match(g.statusEvidence, /no code files/);
  assert.equal(classifyProject([], () => null).statusEvidence, 'the folder is empty');
  const broken = classifyProject(['package.json', 'src/a.js'], () => '{ not json'); assert.equal(broken.status, 'existing'); assert.deepEqual(broken.kinds, [], 'a manifest that cannot be read proves nothing');
  assert.match(classificationText(null), /No project analysis/);
});

test('manifests of many ecosystems are read line by line, also when they are large', () => {
  assert.deepEqual(dependenciesOf('requirements.txt', 'Django==5.0\n# comment\nflask-login>=0.6\n-r base.txt\n'), ['django', 'flask-login']);
  assert.deepEqual(dependenciesOf('go.mod', 'module x\nrequire github.com/lib/pq v1.10.0\nrequire (\n\tgo.mongodb.org/mongo-driver v1.15.0\n\tnot-a-module\n)\n'), ['github.com/lib/pq', 'go.mongodb.org/mongo-driver']);
  assert.deepEqual(dependenciesOf('Gemfile', "source 'https://rubygems.org'\ngem 'rails'\ngem \"devise\"\n"), ['rails', 'devise']);
  assert.ok(dependenciesOf('Cargo.toml', '[package]\nname = "x"\n[dependencies]\naxum = "0.7"\n[[bin]]\nname = "x"\n').includes('cargo:bin'));
  assert.deepEqual(deploymentDetails('Dockerfile', 'FROM --platform=linux/amd64 node:20 AS build\nEXPOSE 3000 9229\nFROM nginx\n'), { images: ['node:20', 'nginx'], ports: ['3000', '9229'] });
  // Large or hostile input stays fast: each expression runs on one line at a time without nested repetition.
  const started = performance.now();
  dependenciesOf('go.mod', `require ${'a.'.repeat(200_000)}\n`); dependenciesOf('Project.csproj', `<PackageReference ${' '.repeat(300_000)}`); dependenciesOf('pubspec.yaml', `${' '.repeat(300_000)}x`); debtMarks(`// ${' '.repeat(300_000)}`);
  assert.ok(performance.now() - started < 2000, 'linear on large input');
});

test('set-up records the classification of the project, with its evidence', (t) => {
  const { ctx } = makeProject(t, { files: { 'package.json': pkg({ name: 'api', private: true, type: 'module', dependencies: { fastify: '4', mongoose: '8' } }), 'src/routes/a.mjs': 'export const a = 1;\n' } });
  const c = ctx.state.meta.detected.classification; assert.equal(c.status, 'existing');
  assert.deepEqual(c.kinds.map((k) => k.kind), ['backend', 'api']); assert.deepEqual(c.database.map((x) => x.name), ['MongoDB']); assert.equal(c.read, undefined, 'only conclusions are stored');
});
