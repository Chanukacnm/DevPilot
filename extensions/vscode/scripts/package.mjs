// Builds the VS Code extension package (VSIX) without any tool to install: a ZIP with the extension, its manifest and content types.
// The same files always give the same bytes.
//
//   node extensions/vscode/scripts/package.mjs [output folder]
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zip, unzip } from '../../../scripts/build-package.mjs';

const ext = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ext, 'package.json'), 'utf8'));
const FILES = ['package.json', 'extension.js', 'README.md', 'CHANGELOG.md', ...['lib', 'resources'].flatMap((d) => fs.readdirSync(path.join(ext, d)).sort().map((f) => `${d}/${f}`))];
const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

for (const f of FILES) if (!fs.statSync(path.join(ext, f)).isFile()) throw new Error(`${f} is missing`);
for (const ref of [pkg.main, pkg.icon, ...pkg.contributes.viewsContainers.activitybar.map((v) => v.icon)]) if (!FILES.includes(path.posix.normalize(ref))) throw new Error(`${ref} is referenced but not packed`);

const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${esc(pkg.name)}" Version="${esc(pkg.version)}" Publisher="${esc(pkg.publisher)}" />
    <DisplayName>${esc(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${esc(pkg.description)}</Description>
    <Tags>${esc(pkg.keywords.join(','))}</Tags>
    <Categories>${esc(pkg.categories.join(','))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${esc(pkg.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="${esc(pkg.extensionKind.join(','))}" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="${esc(pkg.galleryBanner.color)}" />
      <Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="${esc(pkg.galleryBanner.theme)}" />
${pkg.repository?.url ? `      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${esc(pkg.repository.url)}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${esc(pkg.repository.url)}" />
` : ''}${pkg.bugs?.url ? `      <Property Id="Microsoft.VisualStudio.Services.Links.Support" Value="${esc(pkg.bugs.url)}" />
` : ''}${pkg.homepage ? `      <Property Id="Microsoft.VisualStudio.Services.Links.Learn" Value="${esc(pkg.homepage)}" />
` : ''}      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
      <Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="Free" />
    </Properties>
    <Icon>extension/${esc(pkg.icon)}</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/${esc(pkg.icon)}" Addressable="true" />
  </Assets>
</PackageManifest>
`;
const types = [...new Set(FILES.map((f) => path.extname(f).toLowerCase()))].sort();
const TYPE = { '.js': 'application/javascript', '.json': 'application/json', '.md': 'text/markdown', '.png': 'image/png', '.svg': 'image/svg+xml' };
for (const t of types) if (!TYPE[t]) throw new Error(`No content type for ${t}`);
const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".vsixmanifest" ContentType="text/xml" />${types.map((t) => `<Default Extension="${t}" ContentType="${TYPE[t]}" />`).join('')}</Types>
`;

const entries = [
  { name: '[Content_Types].xml', mode: 0o644, data: Buffer.from(contentTypes) },
  { name: 'extension.vsixmanifest', mode: 0o644, data: Buffer.from(manifest) },
  ...FILES.map((f) => ({ name: `extension/${f}`, mode: 0o644, data: fs.readFileSync(path.join(ext, f)) })),
];
const bytes = zip(entries);
for (const f of unzip(bytes)) { const want = entries.find((e) => e.name === f.name); if (!want || Buffer.compare(want.data, f.data) !== 0) throw new Error(`${f.name} was not packed correctly`); }
const outDir = path.resolve(process.argv[2] ?? path.join(ext, 'dist')); fs.mkdirSync(outDir, { recursive: true });
const file = path.join(outDir, `${pkg.name}-${pkg.version}.vsix`); fs.writeFileSync(file, bytes);
const sum = createHash('sha256').update(bytes).digest('hex'); fs.writeFileSync(`${file}.sha256`, `${sum}  ${path.basename(file)}\n`);
console.log(`${path.basename(file)}: ${entries.length} files, ${Math.round(bytes.length / 1024)} KB\nsha256 ${sum}`);
