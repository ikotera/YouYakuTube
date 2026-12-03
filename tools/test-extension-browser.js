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
        fs.cpSync(path.join(resources, "images"), path.join(directory, "images"), { recursive: true });
        fs.cpSync(path.join(resources, "prompts"), path.join(directory, "prompts"), { recursive: true });
        // 実ページの配置だけを検証する入口。配布物には含めず、APIも呼ばない。
        if (process.env.TEST_PANEL_ONLY === "1") {
            // 初回worker起動のstorage書込みとdocument_startが競合しても、
            // 配置試験では自動字幕取得を開始しない。
            fs.writeFileSync(path.join(directory, "content.js"), fs.readFileSync(path.join(resources, "content.js"), "utf8")
                .replace("autoSummarizeOnWatchOpen: true", "autoSummarizeOnWatchOpen: false"));
            fs.appendFileSync(path.join(directory, "content.js"), `
document.addEventListener('youyaku-test-panel', () => showPanel({ok:true,text:JSON.stringify({
 summary:'これは要約パネルの表示確認用サンプルです。実際の動画内容の要約ではありません。説明欄とコメント欄の間に配置し、動画を見ながら読むことができます。',
 key_points:Array.from({length:20},(_,i)=>({timestamp:'0:'+String(i*2).padStart(2,'0'),point:'確認用ポイント '+(i+1)+'。長い要約でも本文はページと一緒にスクロールし、圧縮率やコピーの操作はヘッダーから利用できます。'})),
 conclusion:'要約をYouTubeページに埋め込んで表示します。'
})},{videoId:currentWatchVideoId(),button:document.getElementById(WATCH_BUTTON_ID),transcript:'表示確認用字幕'}));`);
        }
        fs.writeFileSync(path.join(directory, "alias.js"), "globalThis.browser = chrome;");
        fs.writeFileSync(path.join(directory, "runner.js"), `
globalThis.browser = {storage:chrome.storage,scripting:chrome.scripting,runtime:{id:chrome.runtime.id,onMessage:chrome.runtime.onMessage,getURL:chrome.runtime.getURL,
sendNativeMessage:async (...args)=>{const request=args.at(-1);return request.type==='summarize'?{ok:true,text:JSON.stringify({summary:'拡張通信の回帰テストが完了しました。',key_points:[{timestamp:'0:00',point:'取得した字幕を背景処理へ渡し、結果をパネルへ表示しました。'}],conclusion:'拡張通信は動作しています。',source_mode:'youtube-caption'})}:{ok:true}}};
// 自動停止で広告まで止めると、SPA回帰試験が広告終了を永久に待つため無効化する。
chrome.storage.local.set({autoSummarizeOnWatchOpen:false,pauseOnWatchOpen:false});
importScripts('background.js');`);
        fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify({
            manifest_version: 3, name: "YouYakuTube regression fixture", version: JSON.parse(fs.readFileSync(path.join(resources, "manifest.json"), "utf8")).version,
            background: { service_worker: "runner.js" },
            permissions: ["storage", "scripting"], host_permissions: ["https://www.youtube.com/*"],
            content_scripts: [{matches: ["https://www.youtube.com/*"], js: ["alias.js", "content.js"], run_at: "document_start"}],
            web_accessible_resources: [{ resources: ["images/*"], matches: ["https://www.youtube.com/*"] }],
        }));
        await run(["--extension", directory, "open", "https://www.youtube.com/watch?v=Qh6jg3FymXY"]);
        await run(["set", "viewport", "1200", "1000"]);
        if (process.env.TEST_PANEL_ONLY === "1") {
            await run(["wait", "--fn", "!!document.querySelector('#youyaku-watch-button') && !!document.querySelector('ytd-watch-metadata')"]);
            await run(["eval", "document.dispatchEvent(new Event('youyaku-test-panel'))"]);
            await run(["wait", "--fn", "!!document.querySelector('#below > #youyaku-panel .youyaku-body')"]);
            console.log(await run(["eval", `(()=>{
                const p=document.querySelector('#youyaku-panel'),m=document.querySelector('ytd-watch-metadata'),c=document.querySelector('#comments');
                if(!(m.compareDocumentPosition(p)&Node.DOCUMENT_POSITION_FOLLOWING) || !(p.compareDocumentPosition(c)&Node.DOCUMENT_POSITION_FOLLOWING))throw new Error('panel order');
                if(getComputedStyle(p).position!=='relative'||getComputedStyle(p.querySelector('.youyaku-body')).overflowY!=='visible')throw new Error('panel layout');
                document.querySelector('#movie_player video')?.pause();
                return 'live YouTube: metadata -> inline summary -> comments, one page scroll';
            })()`]));
            for (const pin of [false, true]) {
                await run(["set", "viewport", "1000", "1100"]);
                await run(["eval", `(()=>{const b=document.querySelector('.youyaku-pin');if((b.getAttribute('aria-pressed')==='true')!==${pin})b.click()})()`]);
                await run(["wait", "--fn", `document.documentElement.classList.contains('youyaku-split-view')===${pin}`]);
                await run(["eval", "document.querySelector('#youyaku-panel').scrollIntoView({block:'start',behavior:'instant'})"]);
                console.log(await run(["eval", `(()=>{
                    const p=document.querySelector('#youyaku-panel'),h=p.querySelector('.youyaku-header'),scroller=${pin} ? document.querySelector('#columns') : document.scrollingElement;
                    const before=h.getBoundingClientRect().top;scroller.scrollTop+=180;
                    if(Math.abs(h.getBoundingClientRect().top-before)>2)throw new Error('header did not stick');
                    if(document.documentElement.hasAttribute('dark') && getComputedStyle(p).backgroundColor!=='rgb(39, 39, 39)')throw new Error('dark theme');
                    return 'sticky header and YouTube theme verified';
                })()`]));
                console.log(await run(["eval", `(()=>{const p=document.querySelector('#youyaku-panel'),r=p.getBoundingClientRect(),h=p.querySelector('.youyaku-header').getBoundingClientRect();if(r.width<=0||h.width>r.width+1||r.right>innerWidth+1)throw new Error('panel overflow');return 'pin=${pin}: width '+Math.round(r.width)+', header '+Math.round(h.top)})()`]));
                if (!pin) {
                    await run(["click", '[data-playback-action="play-toggle"]']);
                    await run(["wait", "--fn", "!document.querySelector('#movie_player video').paused && document.querySelector('[data-playback-action=play-toggle]').getAttribute('aria-label')==='一時停止'"]);
                    await run(["click", '[data-playback-action="play-toggle"]']);
                    await run(["wait", "--fn", "document.querySelector('#movie_player video').paused && document.querySelector('[data-playback-action=play-toggle]').getAttribute('aria-label')==='再生'"]);
                    console.log('live YouTube: unified header plays and pauses the video');
                    await run(["click", '[data-playback-action="speed-up"]']);
                    await run(["wait", "--fn", "!!document.querySelector('#youyaku-playback-value-overlay.is-visible')"]);
                    console.log(await run(["eval", `(()=>{
                        const p=document.querySelector('#movie_player').getBoundingClientRect(),o=document.querySelector('#youyaku-playback-value-overlay'),r=o.getBoundingClientRect();
                        if(!o.textContent.startsWith('再生速度 ')||Math.abs((r.left+r.right-p.left-p.right)/2)>2||Math.abs((r.top+r.bottom-p.top-p.bottom)/2)>2||getComputedStyle(o).pointerEvents!=='none')throw new Error('playback overlay geometry');
                        return 'live YouTube: playback value centered over video';
                    })()`]));
                }
                if (process.env.TEST_SCREENSHOT) {
                    if (!pin) await run(["eval", "document.querySelector('#movie_player').scrollIntoView({block:'center',behavior:'instant'})"]);
                    await run(["screenshot", process.env.TEST_SCREENSHOT.replace(/\.png$/, pin ? '-pinned.png' : '-normal.png')]);
                }
            }
            for (const width of [1200, 800, 480]) {
                await run(["set", "viewport", String(width), "1100"]);
                console.log(await run(["eval", `(()=>{const p=document.querySelector('#youyaku-panel'),h=p.querySelector('.youyaku-header'),r=h.getBoundingClientRect();if(h.scrollWidth>h.clientWidth+1||r.right>innerWidth+1)throw new Error('narrow header overflow');if(document.querySelectorAll('#youyaku-watch-button').length!==1)throw new Error('duplicate summary button');return 'header wraps at viewport ${width}px without overflow'})()`]));
            }
            await run(["eval", "document.querySelector('ytd-topbar-logo-renderer a, a#logo').click()"]);
            await run(["wait", "--fn", "location.pathname==='/' && !document.querySelector('#youyaku-panel')"]);
            await run(["back"]);
            await run(["wait", "--fn", "location.pathname==='/watch' && !!document.querySelector('#youyaku-watch-button')"]);
            await run(["eval", "document.dispatchEvent(new Event('youyaku-test-panel'))"]);
            await run(["wait", "--fn", "document.querySelectorAll('#youyaku-panel').length===1 && !!document.querySelector('#below > #youyaku-panel')"]);
            console.log('live YouTube: home removes old summary, back remounts one panel');
            return;
        }
        await run(["wait", "--fn", "document.querySelector('[data-playback-action=volume-down]:not(:disabled)')"]);
        // 実YouTubeの通常表示・シアター表示を往復。映像とクリップ用ホストの位置を検査する。
        for (const theater of [false, true, false]) {
            await run(["eval", "(()=>{const b=document.querySelector('.youyaku-pin');if(b.getAttribute('aria-pressed')==='true')b.click()})()"]);
            await run(["eval", `(()=>{const w=document.querySelector('ytd-watch-flexy');if(w.hasAttribute('theater')!==${theater})document.querySelector('.ytp-size-button').click()})()`]);
            await run(["wait", "--fn", `document.querySelector('ytd-watch-flexy').hasAttribute('theater')===${theater}`]);
            for (const enabled of [false, true]) {
                await run(["eval", `(()=>{const b=document.querySelector('.youyaku-pin');if((b.getAttribute('aria-pressed')==='true')!==${enabled})b.click()})()`]);
                await run(["wait", "--fn", `document.documentElement.classList.contains('youyaku-split-view')===${enabled}`]);
                if (enabled) {
                    await run(["wait", "--fn", `(()=>{const p=document.querySelector('#movie_player'),h=p.closest('ytd-player'),r=p.getBoundingClientRect(),hr=h.getBoundingClientRect();return !p.closest('#columns') && document.querySelector('ytd-watch-flexy').hasAttribute('theater') && Math.abs(hr.top-r.top)<1 && Math.abs(hr.height-r.height)<1 && r.height>0 && p.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`]);
                }
            }
            console.log(`theater=${theater}: fixed host and visible player verified`);
            await run(["eval", "document.querySelector('.youyaku-pin').click()"]);
            await run(["wait", "--fn", `!document.documentElement.classList.contains('youyaku-split-view') && document.querySelector('ytd-watch-flexy').hasAttribute('theater')===${theater}`]);
            console.log(`pin disabled: original theater=${theater} restored`);
        }
        // ユーザー報告と同じ「YouTubeロゴ→ホーム→サムネイル」を繰り返し、
        // ページ全体を再読込しない遷移後も動画要素へ再接続できることを確認する。
        for (let cycle = 1; cycle <= 3; cycle++) {
            await run(["eval", `(()=>{const logo=document.querySelector('ytd-topbar-logo-renderer a, a#logo');if(!logo)throw new Error('YouTube logo not found');logo.click();return location.href})()`]);
            await run(["wait", "--fn", "location.pathname==='/'"]);
            await run(["eval", "new Promise(resolve=>setTimeout(()=>resolve('home settled'),2000))"]);
            let thumbnailSelector = "a#thumbnail[href^='/watch?v=']";
            const homeHasVideo = /true/.test(await run(["eval", `(()=>[...document.querySelectorAll("${thumbnailSelector}")].some(a=>{const r=a.getBoundingClientRect();return r.width>0&&r.height>0}))()`]));
            if (!homeHasVideo) {
                // 新規プロファイルのホームには推薦動画が出ない場合がある。その場合も
                // ホームから検索結果へSPA遷移し、実サムネイルをクリックして検証する。
                await run(["eval", `(()=>{const input=[...document.querySelectorAll('input#search, input[name="search_query"]')].find(e=>e.getBoundingClientRect().width>0);const button=[...document.querySelectorAll('button#search-icon-legacy, button[aria-label="Search"], button[aria-label="検索"]')].find(e=>e.getBoundingClientRect().width>0);if(!input||!button)throw new Error('YouTube search UI not found');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'technology');input.dispatchEvent(new Event('input',{bubbles:true}));button.click();return 'search submitted'})()`]);
                await run(["wait", "--fn", "location.pathname==='/results'"]);
                thumbnailSelector = "ytd-video-renderer a#thumbnail[href^='/watch?v=']";
            }
            await run(["wait", "--fn", `[...document.querySelectorAll("${thumbnailSelector}")].some(a=>{const r=a.getBoundingClientRect();return r.width>0&&r.height>0})`]);
            await run(["eval", `(()=>{const thumbnail=[...document.querySelectorAll("${thumbnailSelector}")].find(a=>{const r=a.getBoundingClientRect();return r.width>0&&r.height>0});if(!thumbnail)throw new Error('video thumbnail not found');thumbnail.click();return thumbnail.href})()`]);
            // 広告中は操作ボタンが仕様どおり無効になるため、広告終了は待たない。
            // 問題の判定対象はツールバーが一つだけ存在し、「動画を準備中」で
            // 固着せず、通常値または「広告再生中」へ収束することである。
            await run(["wait", "--fn", "location.pathname==='/watch' && document.querySelectorAll('#youyaku-watch-toolbar').length===1 && document.querySelector('.youyaku-speed-status')?.textContent"]);
            const state = await run(["eval", `(()=>{const speed=document.querySelector('.youyaku-speed-status')?.textContent||'';const volume=document.querySelector('.youyaku-volume-status')?.textContent||'';if(speed.includes('準備中')||volume.includes('準備中'))throw new Error('playback controls remain pending');return JSON.stringify({videoId:new URL(location.href).searchParams.get('v'),speed,volume,toolbarCount:document.querySelectorAll('#youyaku-watch-toolbar').length})})()`]);
            console.log(`SPA home/watch cycle ${cycle}: ${state.trim()}`);
        }
        if (process.env.TEST_SPA_ONLY === "1") return;
        if (process.env.TEST_SCREENSHOT) await run(["screenshot", process.env.TEST_SCREENSHOT]);
        console.log(await run(["eval", `(()=>{const p=document.querySelector('#movie_player');window.originalTestSpeed=p.getPlaybackRate();p.setPlaybackRate(1);return 'native speed initialized'})()`]));
        await run(["wait", "--fn", "document.querySelector('video').playbackRate===1"]);
        await run(["eval", "document.querySelector('[data-playback-action=speed-up]').click()"]);
        await run(["wait", "--fn", "document.querySelector('#movie_player').getPlaybackRate()===1.1 && document.querySelector('video').playbackRate===1.1"]);
        await run(["eval", "document.querySelector('.ytp-settings-button').click()"]);
        await run(["wait", "--fn", "[...document.querySelectorAll('.ytp-menuitem')].some(e=>/Playback speed|再生速度/.test(e.textContent) && e.textContent.includes('1.1'))"]);
        console.log("speed button → native player and settings menu 1.1 verified");
        await run(["eval", "document.querySelector('#movie_player').dispatchEvent(new WheelEvent('wheel',{deltaX:80,deltaY:0,bubbles:true,cancelable:true}))"]);
        await run(["wait", "--fn", "document.querySelector('#movie_player').getPlaybackRate()===1.2 && [...document.querySelectorAll('.ytp-menuitem')].some(e=>/Playback speed|再生速度/.test(e.textContent) && e.textContent.includes('1.2'))"]);
        console.log("horizontal wheel → native player and open settings menu 1.2 verified");
        await run(["eval", "document.querySelector('.ytp-settings-button').click()"]);
        console.log(await run(["eval", `(()=>{const p=document.querySelector('#movie_player');window.originalTestVolume=p.getVolume();window.originalTestMuted=p.isMuted();p.setVolume(50);p.unMute();document.querySelector('[data-playback-action=volume-down]').click();return 'volume command sent'})()`]));
        await run(["wait", "--fn", "document.querySelector('#movie_player').getVolume()===49 && document.querySelector('.ytp-volume-panel').getAttribute('aria-valuenow')==='49'"]);
        console.log("isolated content → background → MAIN: native slider 49% verified");
        if (process.env.TEST_LIVE_TRANSCRIPT !== "1") {
            console.log(await run(["eval", `(()=>{const host=document.createElement('div');host.dataset.targetId='youyaku-test-transcript';host.style.cssText='position:fixed;right:0;bottom:0;width:180px;height:100px;overflow:auto;z-index:9999;background:white;color:black';for(let i=0;i<13;i++){const seconds=i*44;const row=document.createElement('transcript-segment-view-model');const stamp=document.createElement('span');stamp.className='segment-timestamp';stamp.textContent=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');const text=document.createElement('span');text.className='segment-text';text.textContent='これは通信回帰テスト用の字幕であり、実際の動画内容ではありません。';row.append(stamp,text);host.append(row)}document.body.prepend(host);return 'transcript fixture installed (not real video content)'})()`]));
        }
        console.log(await run(["eval", `(()=>{document.querySelector('#youyaku-watch-button').click();return 'summary requested'})()`]));
        await run(["wait", "--fn", "document.querySelector('#youyaku-panel')?.textContent.includes('拡張通信の回帰テストが完了しました。')"]);
        console.log(`${process.env.TEST_LIVE_TRANSCRIPT === "1" ? "live" : "fixture"} transcript → background → mocked native → summary panel: verified`);
        console.log(await run(["eval", `(()=>{const p=document.querySelector('#movie_player');p.setVolume(window.originalTestVolume);if(window.originalTestMuted)p.mute();p.setPlaybackRate(window.originalTestSpeed);return 'volume and speed restored'})()`]));
    } catch (error) {
        console.log(await run(["eval", `JSON.stringify({panel:document.querySelector('#youyaku-panel')?.textContent.slice(0,1500),button:document.querySelector('#youyaku-watch-button')?.textContent,readyState:document.querySelector('video')?.readyState,duration:document.querySelector('video')?.duration,videoRate:document.querySelector('video')?.playbackRate,nativeRate:document.querySelector('#movie_player')?.getPlaybackRate?.(),speedStatus:document.querySelector('.youyaku-speed-status')?.textContent,segments:document.querySelectorAll('ytd-transcript-segment-renderer,transcript-segment-view-model').length})`]).catch(() => "diagnostic unavailable"));
        console.log(await run(["errors"]).catch(() => ""));
        throw error;
    } finally {
        await run(["close"]).catch(() => {});
        fs.rmSync(directory, {recursive:true,force:true});
    }
}
main().catch(error => {console.error(error);process.exitCode=1;});
