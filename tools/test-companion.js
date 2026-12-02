// 実際のRust実行ファイルへChrome Native Messagingと同じフレームを送り、
// JSONプロトコルと複数要求の応答をAPIキーなしで確認する。
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");

const executable = path.join(
    __dirname,
    "..",
    "native",
    "target",
    "debug",
    process.platform === "win32" ? "youyaku-companion.exe" : "youyaku-companion",
);

function frame(value) {
    const payload = Buffer.from(JSON.stringify(value), "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32LE(payload.length);
    return Buffer.concat([length, payload]);
}

async function main() {
    const child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] });
    const responses = [];
    let buffer = Buffer.alloc(0);
    let stderr = "";

    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
            const length = buffer.readUInt32LE(0);
            if (buffer.length < length + 4) return;
            responses.push(JSON.parse(buffer.subarray(4, length + 4).toString("utf8")));
            buffer = buffer.subarray(length + 4);
        }
    });

    child.stdin.write(frame({ type: "ping", requestId: "ping-1" }));
    child.stdin.write(frame({ type: "listProviders", requestId: "providers-1" }));
    child.stdin.end();

    const exitCode = await new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
    });
    assert.equal(exitCode, 0, stderr);
    assert.equal(responses.length, 2);
    assert.equal(responses[0].ok, true);
    assert.equal(responses[0].requestId, "ping-1");
    const providerIds = responses[1].providers.map((provider) => provider.id);
    assert.ok(providerIds.includes("gemini"), providerIds.join(","));
    assert.ok(providerIds.includes("claude"), providerIds.join(","));
    assert.equal(responses[1].requestId, "providers-1");
    console.log("companion native messaging: ping and provider discovery passed");
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
