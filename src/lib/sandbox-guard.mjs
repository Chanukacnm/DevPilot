// Loaded before every generated script. Node's permission mode limits files and programs but not the network, so the
// places every network function goes through are closed here, together with ways to reach them again or to end programs.
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';

const no = (what) => function refused() { throw new Error(`Generated scripts cannot use ${what}.`); };
const close = (target, names, what) => { for (const n of names) { try { Object.defineProperty(target, n, { value: no(what), writable: false, configurable: false, enumerable: true }); } catch { /* not present or already closed */ } } };

close(net.Socket.prototype, ['connect'], 'the network'); close(net.Server.prototype, ['listen'], 'the network');
close(net, ['connect', 'createConnection'], 'the network');
close(dgram.Socket.prototype, ['bind', 'connect', 'send', 'addMembership'], 'the network');
for (const t of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) close(t, Object.getOwnPropertyNames(t).filter((n) => /^(lookup|resolve|reverse|setServers)/.test(n)), 'the network');
for (const n of ['fetch', 'WebSocket', 'EventSource']) close(globalThis, [n], 'the network');
close(process, ['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen'], 'internal modules');
close(process, ['kill', '_kill', '_debugProcess', 'chdir', 'setuid', 'setgid'], 'other processes');
syncBuiltinESMExports();
