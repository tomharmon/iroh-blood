import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [blood, rust] = process.argv.slice(2);
assert(blood && rust, "usage: node tools/check-backend.mjs BLOOD_PROBE RUST_IROH_INTEROP");
const children = new Set();

function start(bin, ...args) {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    children.add(child);
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
    const done = once(child, "close").then(([code]) => {
        children.delete(child);
        return { code, output, errors };
    });
    // The caller observes the rejection via done; avoid an unhandled rejection while waiting for stdout.
    done.catch(() => {});
    return { child, done, output: () => output };
}

async function within(promise) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => { timer = setTimeout(() => reject(Error("probe timed out")), 12000); }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function ready(proc, parse) {
    let changed;
    const found = new Promise((resolve) => {
        changed = () => { const value = parse(proc.output()); if (value) resolve(value); };
        proc.child.stdout.on("data", changed);
        changed();
    });
    try {
        return await within(Promise.race([
            found,
            proc.done.then(({ errors }) => { throw Error(`peer exited before ready: ${errors}`); }),
        ]));
    } finally {
        proc.child.stdout.off("data", changed);
    }
}

async function checked(proc) {
    const result = await within(proc.done);
    assert.equal(result.code, 0, result.errors || result.output);
    return result.output;
}

const tmp = await mkdtemp(join(tmpdir(), "hex2f-backend-"));
let web;
try {
    for (const name of ["ca", "other"]) {
        execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-subj", `/CN=${name}`, "-addext", "basicConstraints=critical,CA:TRUE",
            "-addext", "keyUsage=critical,keyCertSign,cRLSign",
            "-keyout", join(tmp, `${name}.key`), "-out", join(tmp, `${name}.pem`)], { stdio: "ignore" });
    }
    execFileSync("openssl", ["req", "-new", "-newkey", "rsa:2048", "-nodes",
        "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
        "-addext", "basicConstraints=critical,CA:FALSE", "-addext", "extendedKeyUsage=serverAuth",
        "-addext", "keyUsage=critical,digitalSignature",
        "-keyout", join(tmp, "server.key"), "-out", join(tmp, "server.csr")], { stdio: "ignore" });
    execFileSync("openssl", ["x509", "-req", "-days", "1", "-copy_extensions", "copy",
        "-in", join(tmp, "server.csr"), "-CA", join(tmp, "ca.pem"), "-CAkey", join(tmp, "ca.key"),
        "-CAcreateserial", "-out", join(tmp, "server.pem")], { stdio: "ignore" });
    web = createServer({
        key: await readFile(join(tmp, "server.key")),
        cert: await readFile(join(tmp, "server.pem")),
        minVersion: "TLSv1.3",
    }, (_, res) => res.end("awslc-probe"));
    web.listen(0, "127.0.0.1");
    await once(web, "listening");
    const port = String(web.address().port);
    await checked(start(blood, "https", port, join(tmp, "ca.pem")));
    const rejected = await within(start(blood, "https", port, join(tmp, "other.pem")).done);
    assert.equal(rejected.code, 1, "HTTPS accepted an unrelated trust anchor");
    assert.match(rejected.errors, /HTTPS handshake: TLS:/);
    console.log("AWS-LC HTTPS: accepted the trusted server, rejected the wrong anchor");

    const rustServer = start(rust, "serve");
    const [rustId, rustAddr] = await ready(rustServer, (out) =>
        /^id (\S+)\naddr (127\.0\.0\.1:\d+)\nready\n/m.exec(out)?.slice(1));
    await checked(start(blood, "connect", rustId, rustAddr));
    assert.match(rustServer.output(), /^accepted \S+ interop\/1$/m);
    rustServer.child.stdin.end();
    await checked(rustServer);
    console.log("Direct QUIC: hex2f dialed Rust Iroh and verified the expected peer key");

    const bloodServer = start(blood, "serve");
    const [bloodId, bloodAddr] = await ready(bloodServer, (out) =>
        /^(\S+) (127\.0\.0\.1:\d+)\n/m.exec(out)?.slice(1));
    const output = await checked(start(rust, "connect", bloodId, "--addr", bloodAddr));
    const [, rustClient] = /^id (\S+)$/m.exec(output) ?? [];
    assert(rustClient, output);
    assert(output.includes(`connected ${bloodId}`), output);
    assert.match(output, /^echo .+/m);
    assert((await checked(bloodServer)).includes(`accepted ${rustClient}`));
    console.log("Direct QUIC: Rust Iroh dialed hex2f; both sides reported the expected peer keys");
} finally {
    for (const child of children) child.kill("SIGKILL");
    web?.close();
    await rm(tmp, { recursive: true, force: true });
}
