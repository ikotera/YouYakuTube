// Chrome の実拡張として、分離された content/background/MAIN 間の通信を検証する。
// 字幕とSafariのnative通信を固定fixtureにし、GeminiとAPIキーには接続しない。
// TEST_LIVE_TRANSCRIPT=1 の場合のみ実動画の字幕取得も試す（未ログイン・配信差に依存）。
// 一時フォルダは終了時に削除する。既存のブラウザプロファイルは使用しない。
// 実行: node tools/test-extension-browser.js
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const resources = path.join(__dirname, "../Shared (Extension)/Resources");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "youyaku-extension-test-"));
const session = `youyaku-extension-${process.pid}`;
function run(args) {
    return new Promise((resolve, reject) => {
        const child = spawn("agent-browser", ["--session", session, ...args]);
        let output = "";
        child.stdout.on("data", value => output += value);
        child.stderr.on("data", value => output += value);
        child.on("error", reject);
        child.on("close", code => code ? reject(new Error(output)) : resolve(output));
    });
}
async function main() {
    try {
        for (const file of ["content.js", "background.js"]) fs.copyFileSync(path.join(resources, file), path.join(directory, file));
        fs.writeFileSync(path.join(directory, "alias.js"), "globalThis.browser = chrome;");
        fs.writeFileSync(path.join(directory, "runner.js"), `
globalThis.browser = {storage:chrome.storage,scripting:chrome.scripting,runtime:{id:chrome.runtime.id,onMessage:chrome.runtime.onMessage,
sendNativeMessage:async request=>request.type==='summarize'?{ok:true,text:JSON.stringify({summary:'拡張通信の回帰テストが完了しました。',key_points:[{timestamp:'0:00',point:'取得した字幕を背景処理へ渡し、結果をパネルへ表示しました。'}],conclusion:'拡張通信は動作しています。',source_mode:'youtube-caption'})}:{ok:true}}};
chrome.storage.local.set({autoSummarizeOnWatchOpen:false,pauseOnWatchOpen:true});
importScripts('background.js');`);
        fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify({
            manifest_version: 3, name: "YouYakuTube regression fixture", version: "1.0.1",
            background: { service_worker: "runner.js" },
            permissions: ["storage", "scripting"], host_permissions: ["https://www.youtube.com/*"],
            content_scripts: [{matches: ["https://www.youtube.com/*"], js: ["alias.js", "content.js"], run_at: "document_start"}],
        }));
        await run(["--extension", directory, "open", "https://www.youtube.com/watch?v=Qh6jg3FymXY"]);
        await run(["wait", "--fn", "document.querySelector('[data-playback-action=volume-down]:not(:disabled)')"]);
        console.log(await run(["eval", `(()=>{const p=document.querySelector('#movie_player');window.originalTestVolume=p.getVolume();window.originalTestMuted=p.isMuted();p.setVolume(50);p.unMute();document.querySelector('[data-playback-action=volume-down]').click();return 'volume command sent'})()`]));
        await run(["wait", "--fn", "document.querySelector('#movie_player').getVolume()===49 && document.querySelector('.ytp-volume-panel').getAttribute('aria-valuenow')==='49'"]);
        console.log("isolated content → background → MAIN: native slider 49% verified");
        if (process.env.TEST_LIVE_TRANSCRIPT !== "1") {
            console.log(await run(["eval", `(()=>{const host=document.createElement('div');host.dataset.targetId='youyaku-test-transcript';host.style.cssText='position:fixed;right:0;bottom:0;width:180px;height:100px;overflow:auto;z-index:9999;background:white;color:black';for(let i=0;i<13;i++){const seconds=i*44;const row=document.createElement('div');row.className='TranscriptSegmentViewModelHost';const stamp=document.createElement('span');stamp.className='segment-timestamp';stamp.textContent=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');const text=document.createElement('span');text.className='segment-text';text.textContent='これは通信回帰テスト用の字幕であり、実際の動画内容ではありません。';row.append(stamp,text);host.append(row)}document.body.append(host);return 'transcript fixture installed (not real video content)'})()`]));
        }
        console.log(await run(["eval", `(()=>{document.querySelector('#youyaku-watch-button').click();return 'summary requested'})()`]));
        await run(["wait", "--fn", "document.querySelector('#youyaku-panel')?.textContent.includes('拡張通信の回帰テストが完了しました。')"]);
        console.log(`${process.env.TEST_LIVE_TRANSCRIPT === "1" ? "live" : "fixture"} transcript → background → mocked native → summary panel: verified`);
        console.log(await run(["eval", `(()=>{const p=document.querySelector('#movie_player');p.setVolume(window.originalTestVolume);if(window.originalTestMuted)p.mute();return 'volume restored'})()`]));
    } catch (error) {
        console.log(await run(["eval", `JSON.stringify({panel:document.querySelector('#youyaku-panel')?.textContent.slice(0,1500),button:document.querySelector('#youyaku-watch-button')?.textContent,readyState:document.querySelector('video')?.readyState,duration:document.querySelector('video')?.duration,segments:document.querySelectorAll('ytd-transcript-segment-renderer,transcript-segment-view-model').length})`]).catch(() => "diagnostic unavailable"));
        console.log(await run(["errors"]).catch(() => ""));
        throw error;
    } finally {
        await run(["close"]).catch(() => {});
        fs.rmSync(directory, {recursive:true,force:true});
    }
}
main().catch(error => {console.error(error);process.exitCode=1;});
