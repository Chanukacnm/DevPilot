'use strict';
// Finds the DevPilot Claude Code plugin and the Claude Code program on this computer. No VS Code API.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI = path.join('bin', 'devpilot.mjs');
const isPlugin = (dir) => { try { return !!dir && fs.statSync(path.join(dir, CLI)).isFile() && JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8')).name === 'devpilot'; } catch { return false; } };

/** Claude Code's configuration folder, the same rule the plugin itself follows. */
const configDir = (env = process.env, home = os.homedir()) => (env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(home, '.claude'));

/**
 * The plugin folder: the `devpilot.pluginPath` setting when given, otherwise the installation that Claude Code recorded in
 * plugins/installed_plugins.json for a plugin named devpilot. Returns { dir, cli, source } or { error }.
 */
function findPlugin({ setting = '', env = process.env, home = os.homedir() } = {}) {
  if (setting) return isPlugin(setting) ? { dir: path.resolve(setting), cli: path.resolve(setting, CLI), source: 'setting devpilot.pluginPath' } : { error: `The folder in the setting devpilot.pluginPath is not the DevPilot plugin: ${setting}` };
  const file = path.join(configDir(env, home), 'plugins', 'installed_plugins.json');
  let plugins = {}; try { plugins = JSON.parse(fs.readFileSync(file, 'utf8')).plugins ?? {}; } catch { return { error: 'Claude Code has no record of installed plugins here. Install the DevPilot plugin, or set devpilot.pluginPath.' }; }
  const found = Object.entries(plugins).filter(([id]) => /^devpilot@/.test(id)).flatMap(([id, list]) => (Array.isArray(list) ? list : [list]).map((x) => ({ id, dir: x?.installPath, at: Date.parse(x?.lastUpdated ?? x?.installedAt ?? '') || 0 })))
    .filter((x) => isPlugin(x.dir)).sort((a, b) => b.at - a.at);
  return found.length ? { dir: found[0].dir, cli: path.join(found[0].dir, CLI), source: `installed Claude Code plugin ${found[0].id}` } : { error: 'The DevPilot plugin is not installed in Claude Code. Run "DevPilot: Install Claude Code Plugin", or set devpilot.pluginPath.' };
}

/** A program on the PATH, as a file that can be started without a shell. On Windows only .exe and .com files qualify. */
function which(name, env = process.env, platform = process.platform) {
  if (path.isAbsolute(name)) return fs.existsSync(name) ? name : null;
  const exts = platform === 'win32' ? ['.exe', '.com'] : [''];
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) { const f = path.join(dir, name.endsWith(ext) ? name : name + ext); try { if (fs.statSync(f).isFile()) return f; } catch { /* not here */ } }
  }
  if (platform === 'win32' && name === 'claude') { const f = path.join(os.homedir(), '.local', 'bin', 'claude.exe'); if (fs.existsSync(f)) return f; }
  return null;
}

module.exports = { findPlugin, configDir, which, isPlugin };
