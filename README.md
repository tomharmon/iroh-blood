# iroh for Blood

Connects programs by public key instead of by IP address. Give an endpoint the ID of another, and iroh
finds a way there: directly where it can, through NATs and firewalls if need be, and by way of a relay
until then or when nothing else works. What you get is an encrypted QUIC connection to exactly the
endpoint you named.

This is a port of the [`iroh`](https://github.com/n0-computer/iroh/tree/main/iroh) crate, version 1.7.0
(commit `8c8b4be`), to the [Blood](https://github.com/anomalyco/blood) language, along with what it
needs from its companion crates. It speaks the same protocols: endpoints in Blood and Rust connect to
each other, over the same relays and with the same address lookup.

> **Not for production.** Blood itself is pre-alpha, its cryptography and TLS packages are unaudited, and
> so is what this port adds to them: its own QUIC implementation and its own ML-KEM-768. This
> experiment uses AWS-LC for HTTPS and relay TLS. It does not replace the peer QUIC crypto.

## A first program

```blood
namespace app

priv const ALPN: str = "my-app/ping/1"

fn echo(c: iroh.Connection) needs { iroh.Iroh, std.sys.Poll } fails { iroh.ConnectionError, iroh.ReadError, iroh.WriteError, iroh.Interrupted } {
    let (send, recv) = c.accept_bi()?
    send.write(recv.read_to_end(1000)?)?
    send.finish()?
    let _ = c.wait_closed()?
}

pub fn main() fails { iroh.BindError, iroh.ConnectError, iroh.ConnectionError, iroh.WriteError, iroh.ReadError, std.sys.IoError } {
    provide { std.sys.Host, std.tasks.PoolTasks, tls.awslc.Sys, tls.awslc.Live, iroh.dns.Dns.Live, iroh.Iroh.Live, iroh.Hooks.Open } {
        iroh.run() {
            let alpn = std.bytes.of_str(ALPN)
            let server = iroh.Endpoint.bind(iroh.Options { alpns: [alpn.clone()], ..iroh.direct_options() })?
            let client = iroh.Endpoint.bind(iroh.direct_options())?
            scope {
                let serving = fork { server.serve { c => echo(c) ?? () } }
                defer serving.join_ok()
                defer server.close() ?? ()

                let c = client.connect(server.addr(), alpn)?
                let (send, recv) = c.open_bi()?
                send.write(b"ping")?
                send.finish()?
                std.sys.Stdio.write_out(recv.read_to_end(1000)?)?
                c.close(0, b"bye")
                client.close() ?? ()
            }
        }
    }
}
```

- **`iroh.run() { .. }`** is the stretch of the program in which endpoints work. When it is over, all
  connections are closed and all tasks have ended.
- **`Endpoint.serve`** runs its closure for every connection, each in a task of its own. An endpoint can
  offer several protocols; `Connection.alpn` tells which one was asked for.
- **`direct_options()`** stays within the local network. Use `options()` to be found from anywhere by ID
  alone. That uses the public relays and DNS servers of [number 0](https://n0.computer), and asks your
  router to forward a port (`portmap: false` turns that off).

Everything that touches the outside world comes in by the `provide` block, so tests can replace any of it:
`iroh.dns.Dns.Table` answers lookups from a table, for instance.

## Using it

This experiment builds with stock Blood 0.0.29 and no `BLOOD_STD_STORE` override. UDP sends and
receives each datagram separately. This preserves semantics but does not retain the original Linux
batching performance. The earlier stdlib patch is not used by this branch.

In a workspace, copy `pkg/iroh` into yours and list it with its six subfolders as
members, the way `workspace.blood` does here.

A package has to approve what the parts of iroh may do. To use AWS-LC for its `tls.Tls` service,
add this dependency and provide both AWS-LC layers as shown above:

```blood
Package {
    name: "app"
    caps: [.Stdio, .Fs, .Net, .Clock, .Random, .Scheduler, .Env]
    deps: [
        Dep { name: "iroh", caps: [.Fs, .Net, .Clock, .Random, .Scheduler, .Env], source: .Git { url: "URL", rev: "REV", path: "pkg/iroh" } }
        Dep { name: "iroh.dns", caps: [.Fs, .Net, .Clock, .Random, .Scheduler, .Env], source: .Git { url: "URL", rev: "REV", path: "pkg/iroh/dns" } }
        Dep { name: "tls", source: .Blood, caps: [.Fs] }
        Dep { name: "tls.awslc", source: .Blood, caps: [.Fs, .Random], allow_ffi: true }
    ]
    grants: [
        Grant { via: ["iroh", "iroh.base"], source: .Git { url: "URL", path: "pkg/iroh/base" }, caps: [.Random] }
        Grant { via: ["iroh", "iroh.quic"], source: .Git { url: "URL", path: "pkg/iroh/quic" }, caps: [.Random] }
        Grant { via: ["iroh", "iroh.net"], source: .Git { url: "URL", path: "pkg/iroh/net" }, caps: [.Fs, .Net, .Clock, .Random] }
        Grant { via: ["iroh", "iroh.portmap"], source: .Git { url: "URL", path: "pkg/iroh/portmap" }, caps: [.Fs, .Net, .Clock, .Random] }
        Grant { via: ["iroh", "iroh.relay"], source: .Git { url: "URL", path: "pkg/iroh/relay" }, caps: [.Fs, .Net, .Clock, .Random, .Scheduler, .Env] }
        Grant { via: ["iroh", "iroh.net", "tls.io"], source: .Blood, caps: [.Fs, .Net] }
    ]
}
```

## What is where

| Package | What it does | Upstream |
|---|---|---|
| `iroh` | Endpoints, connections and streams; choosing paths; staying reachable | `iroh` |
| `iroh.base` | Keys, IDs, addresses, relay URLs | `iroh-base` |
| `iroh.quic` | QUIC with multipath and NAT traversal, TLS 1.3 with raw public keys, ML-KEM-768 | `noq` |
| `iroh.relay` | The relay protocol: client, and a relay server | `iroh-relay` |
| `iroh.dns` | DNS, the records that announce endpoints, pkarr, HTTP | `iroh-dns` |
| `iroh.portmap` | Port forwarding by PCP, NAT-PMP and UPnP | `portmapper` |
| `iroh.net` | Sockets, deadlines, TLS streams | |

`iroh.quic` and the heart of `iroh` do no I/O. They are told what arrived and what time it is, and answer
what to send. A simulated network can therefore test hours of loss, NATs and dead links in moments. Around
that core sits one service, `Iroh`, which holds all state behind a lock; endpoints, connections and streams
are plain values that name a part of it, and can be copied freely.

## Speed

Historical results from the original port, not measurements of this branch.
Compared with upstream 1.7.0 on Linux, server and client in a container each with two cores and 512 MB,
on one machine. Medians of five runs.

| | Rust | Blood | Blood, standard library as released |
|---|---|---|---|
| Download, one stream | 317 MB/s | 622 MB/s | 146 MB/s |
| Upload, one stream | 313 MB/s | 616 MB/s | 147 MB/s |
| Download, eight streams | 233 MB/s | 574 MB/s | 145 MB/s |
| CPU time for a 1 GB download, both sides | 7.1 s | 3.7 s | 14.9 s |
| Small requests, 64 at a time | 29,800/s | 45,000/s | 42,500/s |
| New connection | 1.23 ms | 0.95 ms | 0.97 ms |
| Memory of the server for each connection | 87 KB | 204 KB | 203 KB |

Part of this is tuning rather than language: we hand the kernel up to 64 datagrams at a time, upstream at
most 10. With 10, a download on one stream ran at 447 MB/s. There was no real network card involved, and
over a link with a round trip of 40 ms all of them were equally fast. The last column is the port as it was
before it needed the patch. Only Linux takes many datagrams at a time so far; Windows and macOS get larger
buffers and nothing else from the patch.

## From Rust to Blood

| Rust | Blood |
|---|---|
| `Endpoint::builder(presets::N0)` | `Endpoint.bind(options())`: options are a struct, not a builder |
| `Router`, `ProtocolHandler` | `Endpoint.serve { c => .. }`, and a `match` on `c.alpn()` |
| `Incoming` and its filter | `Endpoint.serve_some`, whose first closure judges a `Visitor`; or `serve_incoming` |
| `EndpointHooks`, `AddressLookup` | a layer of your own for the service `Hooks` |
| `Watcher`s | calls such as `addr_change(known)`, which return once there is something other than `known` |
| `CustomTransport` | `Options.transports` and `Transport`, two ends of a queue |
| Dropping an endpoint or stream | `close`, `finish` or `reset`, best with `defer` |

## Examples

Run them with `blood run examples.NAME.main`; each says at its top what it takes. With the environment
variable `IROH_EXAMPLES_LOCAL=1` they use no servers and leave the router alone.

| Example | Shows |
|---|---|
| `echo` | The smallest whole program |
| `listen`, `connect` | Two programs, by streams or by datagrams |
| `search` | A small protocol of one's own |
| `transfer` | Throughput; works against upstream's example of the same name |
| `early_data` | A first request without a round trip (0-RTT) |
| `hybrid_only` | Insisting on post-quantum key exchange |
| `incoming_filter`, `screening` | Deciding whom to let in, before the handshake |
| `auth`, `monitor` | Hooks: a password in front of any protocol; watching connections |
| `affinity` | Streams that only use direct paths |
| `custom_transport` | A medium of one's own next to, or instead of, IP |
| `home_relay` | How things stand with the relay |

## What is missing or different

Not ported:

- qlog, and statistics by frame type
- choosing the crypto provider (only the key exchange can be chosen), the time source, the token log and
  the generator of connection IDs
- the local address on which a connection came in, and the preferred address of QUIC servers
- in `transfer`, JSON output and the settings for servers of one's own

Held back by what Blood 0.0.28 offers without foreign code, of which this port has none:

- On Windows and macOS, datagrams go to and from the kernel one at a time, even with our patch. Upstream
  hands over many at once on Windows too.
- No ECN.
- Only the machine's IPv4 addresses can be listed, so IPv6 addresses are known only as others see them.
- Changes of the network are noticed by looking every two seconds, and the router's address is a guess.
- Connections to relays and other HTTPS servers use classical key exchange, and relays are shown who we
  are by the handshake of the relay protocol rather than within TLS.
- On Windows, TXT records are looked up at public name servers rather than at the system's own.
- HTTPS servers cannot be reached through a proxy that itself speaks HTTPS.

Simpler than upstream:

- Which path to use, and which addresses to publish, is a matter of settings rather than functions.
- The relay server has no rate limits, does not answer QUIC address discovery, and sets up TLS anew for
  every connection. It is good for tests and small deployments.

## Working on it

With stock Blood 0.0.29:

```sh
blood test     # everything, without the Internet
blood check
blood lint
```

### Backend and wire interoperability probe

```sh
blood build examples.backend_probe.main -o /tmp/hex2f-backend-probe
node tools/check-backend.mjs /tmp/hex2f-backend-probe /path/to/iroh-interop
```

The harness uses the [biroh Rust Iroh 1.7.0 test peer](https://github.com/DwieDave/biroh/tree/885357ad35f800def2999a58cc72c19810da15c3/pkg/iroh/interop)
and runs on loopback only. It checks HTTPS acceptance with a pinned test CA and rejection with
an unrelated CA, then checks direct QUIC with the Rust peer in both roles. The QUIC probe tests
the existing raw-public-key handshake; it does not exercise AWS-LC for QUIC, a relay, or NAT traversal.

### What remains for peer QUIC

Provide a separate backend for the crypto used by the QUIC engine. Blood 0.0.29's `crypto.awslc`
can supply Ed25519, HMAC, and AES-GCM. Its public service does not expose all the QUIC operations:
header protection, ChaCha20-Poly1305, and X25519/ML-KEM key exchange still need a backend.
Do not infer that the peer path uses AWS-LC just because the examples supply `tls.awslc.Live`.

## License

MIT or Apache 2.0, as you like, the same as the original. See [LICENSE-MIT](LICENSE-MIT),
[LICENSE-APACHE](LICENSE-APACHE) and [NOTICE](NOTICE).
