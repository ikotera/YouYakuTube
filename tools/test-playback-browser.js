// 実際の content.js を Chromium に読み込み、メディア操作とレイアウトを回帰確認する。
// 設定・字幕をfixtureで準備し、ネイティブ通信を差し替える。Gemini呼び出しや本物の設定変更は発生しない。
// 実行: node tools/test-playback-browser.js（agent-browser が必要）
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const resources = path.join(__dirname, "../Shared (Extension)/Resources");
const version = JSON.parse(fs.readFileSync(path.join(resources, "manifest.json"), "utf8")).version;
const session = `youyaku-regression-${process.pid}`;
const mock = `
window.testSettings = {autoSummarizeOnWatchOpen:false,pauseOnWatchOpen:true,defaultPlaybackSpeed:1.5,splitPlayerView:true,wheelPlaybackControls:true,playbackWheelSensitivity:1,volumeWheelSensitivity:2};
window.testListeners = []; window.testRequests = [];
window.browser = {
 storage:{local:{get:async keys=>{if(window.testLogStall && keys==='youyaku:logs')return new Promise(()=>{});return {...testSettings}},remove:async()=>{},set:async values=>{
   Object.assign(testSettings,values);
   testListeners.forEach(f=>f(Object.fromEntries(Object.entries(values).map(([k,v])=>[k,{newValue:v}])),'local'));
 }},onChanged:{addListener:f=>testListeners.push(f)}},
 runtime:{getURL:()=>'',getManifest:()=>({version:'${version}'}),sendNativeMessage:async()=>({ok:false}),
 sendMessage:async request=>{testRequests.push(request);if(window.testBackgroundListener)return window.testBackgroundListener(request,{id:'fixture',frameId:0,tab:{id:1},url:'https://www.youtube.com'+(window.testSenderUrlOverride||location.pathname+location.search)});return {ok:false};}}
};`;
const fixture = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0} #masthead-container{position:fixed;top:0;height:56px;width:100%}
ytd-watch-flexy{display:block;margin-top:56px} #columns{display:flex} #primary{width:70%}
#player,#movie_player{height:360px} #movie_player{background:black} video{height:100%;width:100%}
ytd-player{display:block;overflow:hidden;clip-path:inset(0);height:360px} ytd-player>#container{height:100%}
#comments{height:2500px} #secondary{width:30%}
</style><script>${mock}</script><script src="/content.js" defer></script></head><body>
<div id="masthead-container">YouTube fixture</div><ytd-watch-flexy video-id="abcdefghijk">
<div id="full-bleed-container"></div><div id="columns"><div id="primary"><div id="primary-inner">
<div id="player"><ytd-player id="ytd-player"><div id="container"><div id="movie_player" class="html5-video-player"><video></video><button class="ytp-size-button">Theater</button><div class="ytp-settings-menu"><input></div></div></div></ytd-player></div>
<ytd-watch-metadata><div id="title"><h1>Test video</h1></div></ytd-watch-metadata>
<div id="comments">Comments<textarea></textarea></div></div></div><div id="secondary">Related videos</div></div>
</ytd-watch-flexy><script>
const testPlayer=document.querySelector('#movie_player');
// 実YouTubeと同じく内部APIは0.25〜2倍へ丸め、拡張の範囲外フォールバックを検証する。
testPlayer.setPlaybackRate=value=>{testPlayer.nativeSpeed=Math.min(2,Math.max(0.25,value));testPlayer.querySelector('video').playbackRate=testPlayer.nativeSpeed};
testPlayer.getPlaybackRate=()=>testPlayer.nativeSpeed||1;
testPlayer.currentVideoId='abcdefghijk';
testPlayer.getVideoData=()=>({video_id:testPlayer.currentVideoId});
testPlayer.querySelector('.ytp-size-button').onclick=()=>{
 const w=document.querySelector('ytd-watch-flexy'),host=testPlayer.closest('ytd-player');
 const theater=!w.hasAttribute('theater');w.toggleAttribute('theater',theater);
 // YouTubeの非同期レイアウト変更を模擬する。切替完了前の固定は禁止。
 setTimeout(()=>document.querySelector(theater?'#full-bleed-container':'#player').append(host),30);
};
window.testUnsafePin=false;
new MutationObserver(()=>{if(document.documentElement.classList.contains('youyaku-split-view')&&testPlayer.closest('#columns'))window.testUnsafePin=true}).observe(document.documentElement,{attributes:true,attributeFilter:['class']});
</script><iframe hidden src="/background-fixture"></iframe></body></html>`;
const backgroundFixture = `<!doctype html><script>
window.browser={storage:parent.browser.storage,runtime:{id:'fixture',onMessage:{addListener:f=>parent.testBackgroundListener=f},
sendNativeMessage:async request=>{if(request.type!=='summarize')return {ok:true};parent.nativeSummaryCalls=(parent.nativeSummaryCalls||0)+1;await new Promise(r=>setTimeout(r,100));return {ok:true,text:JSON.stringify({summary:'正常に要約できました。',key_points:[{timestamp:'0:00',point:'重要ポイントのテストです。'}],conclusion:'結語のテストです。',source_mode:'youtube-caption'})}}},
scripting:{executeScript:async ({func,args})=>{await new Promise(r=>setTimeout(r,30));return [{result:parent.eval('('+func.toString()+')(...'+JSON.stringify(args)+')')}]}}};
</script><script src="/background.js"></script>`;
const server = http.createServer((req, res) => {
    const name = req.url.split("?")[0];
    if (name === "/watch") { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(fixture); return; }
    if (name === "/background-fixture") {res.setHeader("Content-Type", "text/html; charset=utf-8");res.end(backgroundFixture);return;}
    if (["/content.js", "/background.js", "/popup.js", "/popup.css", "/popup.html"].includes(name)) {
        res.setHeader("Content-Type", name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" : "text/html; charset=utf-8");
        let text = fs.readFileSync(path.join(resources, name.slice(1)), "utf8");
        // 修正前の「ログ保存待ち」を戻した負の対照。要約完了テストが失敗することを確認する。
        if (name === "/background.js" && process.env.TEST_LEGACY_LOG_GATE === "1") {
            text = text.replace("void storeLocalLog(normalized).catch(() => {});", "await storeLocalLog(normalized);");
        }
        if (name === "/popup.html") text = text.replace("<head>", `<head><script>${mock}</script>`);
        res.end(text); return;
    }
    res.writeHead(404); res.end();
});

function browser(args, input) {
    return new Promise((resolve, reject) => {
        const child = spawn("agent-browser", ["--session", session, ...args]);
        let output = "";
        child.stdout.on("data", data => output += data);
        child.stderr.on("data", data => output += data);
        child.on("error", reject);
        child.on("close", code => code ? reject(new Error(output)) : resolve(output));
        child.stdin.end(input);
    });
}

async function main() {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        await browser(["open", `${base}/watch?v=abcdefghijk`]);
        await browser(["wait", "--fn", "window.testBackgroundListener && document.querySelector('#youyaku-watch-toolbar') && document.querySelector('video').playbackRate === 1.5"]);
        // 実ウィンドウの寸法変更で半分制限の廃止と、縮小後のコメント復帰を確認する。
        for (const [width, height, expected] of [[800, 1000, 450], [1200, 1000, 675], [1920, 1000, 944], [1200, 1000, 675]]) {
            await browser(["set", "viewport", String(width), String(height)]);
            await browser(["wait", "--fn", `Math.abs(document.querySelector('#movie_player').getBoundingClientRect().height - ${expected}) < 1`]);
            console.log(await browser(["eval", "--stdin"], `(()=>{
                const p=document.querySelector('#movie_player').getBoundingClientRect(),c=document.querySelector('#columns').getBoundingClientRect();
                if(Math.abs(p.bottom-c.top)>1 || Math.abs(c.height-(${height}-56-${expected}))>1)throw new Error('remaining comments height');
                return 'resize ${width}x${height}: player ${expected}px, comments '+c.height+'px';
            })()`));
        }
        console.log(await browser(["eval", "--stdin"], `
(async()=>{
 const passed=window.playbackTestPassed=[];
 function check(value,message){if(!value)throw new Error(message);passed.push(message)}
 const settle=()=>new Promise(r=>setTimeout(r,1000));
 const v=document.querySelector('video'), p=document.querySelector('#movie_player'), w=document.querySelector('ytd-watch-flexy'), cols=document.querySelector('#columns');
 p.setVolume=value=>{p.nativeVolume=value;v.volume=value/100;p.dataset.sliderVolume=String(value)};p.mute=()=>{v.muted=true};p.unMute=()=>{v.muted=false};
 const click=a=>document.querySelector('[data-playback-action="'+a+'"]').click();
 const wheel=(target,x,y,extra={})=>{const e=new WheelEvent('wheel',{deltaX:x,deltaY:y,bubbles:true,cancelable:true,...extra});target.dispatchEvent(e);return e.defaultPrevented};
 await settle();
 check(document.querySelector('#youyaku-watch-button .youyaku-watch-logo'),'summary button has brand logo');
 const toolbarOrder=[...document.querySelector('#youyaku-watch-toolbar').children].map(element=>
   element.id==='youyaku-watch-button'?'brand':element.dataset.playbackAction ||
   (element.classList.contains('youyaku-speed-status')?'speed-status':element.classList.contains('youyaku-volume-status')?'volume-status':'pin'));
 check(toolbarOrder.join(',')==='brand,speed-up,speed-down,speed-status,volume-up,volume-down,volume-status,pin','toolbar controls use requested order');
 check(getComputedStyle(document.querySelector('#youyaku-watch-button')).backgroundColor==='rgba(0, 0, 0, 0)','summary brand has transparent background');
 check(document.querySelectorAll('[data-playback-action] .youyaku-control-icon').length===4,'four playback pictograms rendered');
 check(document.querySelector('.youyaku-split-toggle .youyaku-pin-icon'),'selected S5 pin pictogram rendered');
 check([...document.querySelectorAll('[data-playback-action]')].every(b=>b.getAttribute('aria-label')&&!b.textContent.trim()),'icon buttons retain accessible labels without text');
 check(!document.querySelector('.youyaku-split-toggle').textContent.trim() && document.querySelector('.youyaku-split-toggle').getAttribute('aria-label'),'pin is icon-only but retains an accessible label');
 check(v.playbackRate===1.5,'default speed (video='+v.playbackRate+', native='+p.nativeSpeed+')');
 check(document.querySelector('.youyaku-speed-status').textContent==='1.5倍','speed has its own status');
 check(document.querySelector('.youyaku-volume-status').textContent==='音量 100%','volume has its own status');
 check(!document.querySelector('.youyaku-split-toggle').classList.contains('is-off'),'enabled pin is not grayed out');
 check(p.nativeSpeed===1.5,'default speed synchronizes player');
 click('speed-up');check(v.playbackRate===1.6,'speed up');
 await settle();check(p.nativeSpeed===1.6,'speed button synchronizes player');
 click('speed-down');check(v.playbackRate===1.5,'speed down');
 click('volume-down');check(v.volume===0.99,'volume down');await settle();check(p.nativeVolume===99 && p.dataset.sliderVolume==='99','player state and slider synchronized');
 click('volume-up');check(v.volume===1,'volume up');
 for(let i=0;i<30;i++)click('speed-up');check(v.playbackRate===4,'speed ceiling');
 for(let i=0;i<40;i++)click('speed-down');check(v.playbackRate===0.1,'speed floor');
 await settle();check(v.playbackRate===0.1 && p.nativeSpeed===0.25,'out-of-native-range speed uses media fallback');for(let i=0;i<100;i++)click('volume-down');check(v.volume===0 && v.muted,'volume floor and mute');await settle();check(p.nativeVolume===0,'rapid wheel coalescing retains latest volume');
 click('volume-up');check(v.volume===0.01 && !v.muted,'unmute from zero');await settle();
 check(wheel(p,80,0) && v.playbackRate===0.2,'horizontal wheel changes speed');
 await settle();check(p.nativeSpeed===0.25 && v.playbackRate===0.2,'horizontal wheel uses low-speed fallback');
 await browser.storage.local.set({playbackWheelSensitivity:2});await settle();
 check(wheel(p,80,0) && v.playbackRate===0.4,'speed wheel applies configured 2x sensitivity');
 await browser.storage.local.set({playbackWheelSensitivity:1});await settle();
 p.setPlaybackRate(1.7);await settle();check(document.querySelector('.youyaku-speed-status').textContent.includes('1.7倍'),'native menu changes update toolbar');
 click('speed-up');await settle();check(p.nativeSpeed===1.8,'extension increments from native menu value');
 await settle();check(wheel(p,0,-80) && v.volume===0.03,'volume wheel applies default 2x sensitivity');await settle();check(p.nativeVolume===3 && p.dataset.sliderVolume==='3','wheel synchronizes native slider');
 check(!wheel(document.querySelector('#comments'),0,80),'comments retain scrolling');
 check(!wheel(p,0,80,{ctrlKey:true}),'pinch zoom untouched');
 check(!wheel(p.querySelector('input'),0,80),'editable controls untouched');
 check(v.paused && v.currentTime===0,'controls do not start or seek playback');
 const top=p.getBoundingClientRect().top;cols.scrollTop=500;
 check(cols.scrollTop===500 && p.getBoundingClientRect().top===top && scrollY===0,'only lower pane scrolls');
 check(p.getBoundingClientRect().height > (innerHeight-56)/2,'player can exceed half the viewport');
 const host=p.closest('ytd-player');
 const visible=()=>host.getBoundingClientRect().top===56 && host.getBoundingClientRect().height===p.getBoundingClientRect().height && p.contains(document.elementFromPoint(innerWidth/2,200));
 check(visible() && w.hasAttribute('theater') && !p.closest('#columns'),'normal mode enters theater before pinning');
 document.querySelector('.youyaku-split-toggle').click();await settle();check(!host.classList.contains('youyaku-fixed-player-host') && !w.hasAttribute('theater'),'disable restores original normal mode');
 check(document.querySelector('.youyaku-split-toggle').classList.contains('is-off'),'disabled pin is grayed out');
 document.querySelector('.youyaku-split-toggle').click();await settle();check(visible(),'normal mode toggle restores visible player');
 p.querySelector('.ytp-size-button').click();await settle();check(!document.documentElement.classList.contains('youyaku-split-view') && !w.hasAttribute('theater'),'native normal selection releases fixed layout');
 document.querySelector('.youyaku-split-toggle').click();await settle();check(visible() && !testUnsafePin,'no fixed CSS before leaving columns');
 Object.defineProperty(v,'videoWidth',{get:()=>4,configurable:true});Object.defineProperty(v,'videoHeight',{get:()=>3,configurable:true});
 v.dispatchEvent(new Event('loadedmetadata'));check(Math.abs(p.getBoundingClientRect().height-900)<1,'metadata applies intrinsic aspect ratio');
 Object.defineProperty(v,'videoWidth',{get:()=>16,configurable:true});Object.defineProperty(v,'videoHeight',{get:()=>9,configurable:true});
 v.dispatchEvent(new Event('resize'));check(Math.abs(p.getBoundingClientRect().height-675)<1,'video resize updates aspect ratio');
 return {passed};
})()`));
        // 一回の評価を短く保つ。長時間評価のタイムアウト・自動再送による二重操作を避ける。
        console.log(await browser(["eval", "--stdin"], `
(async()=>{
 const passed=window.playbackTestPassed;
 function check(value,message){if(!value)throw new Error(message);passed.push(message)}
 const settle=()=>new Promise(r=>setTimeout(r,1000));
 const v=document.querySelector('video'), p=document.querySelector('#movie_player'), w=document.querySelector('ytd-watch-flexy');
 const click=a=>document.querySelector('[data-playback-action="'+a+'"]').click();
 const wheel=(target,x,y)=>{const e=new WheelEvent('wheel',{deltaX:x,deltaY:y,bubbles:true,cancelable:true});target.dispatchEvent(e);return e.defaultPrevented};
 const sender={id:'fixture',frameId:0,tab:{id:1},url:'https://www.youtube.com/watch?v=abcdefghijk'};
 const request={type:'setPlayerPlaybackRate',videoId:'abcdefghijk',playbackRate:1.4};
 check(!(await testBackgroundListener({...request,playbackRate:4.1},sender)).ok,'out-of-range speed rejected');
 check(!(await testBackgroundListener(request,{...sender,frameId:1})).ok,'subframe speed request rejected');
 check(!(await testBackgroundListener({...request,videoId:'oldvideoid1'},sender)).ok,'stale-video speed request rejected');
 p.currentVideoId='oldvideoid1';
 const staleInternalId=await testBackgroundListener(request,sender);
 check(staleInternalId.ok,'stale getVideoData ID does not block the live watch player');
 p.currentVideoId='abcdefghijk';
 const highSpeed=await testBackgroundListener({...request,playbackRate:2.1},sender);
 check(highSpeed.ok && highSpeed.syncMode==='media-element-fallback' && v.playbackRate===2.1 && p.nativeSpeed===2,'high speed fallback accepted');
 const lowSpeed=await testBackgroundListener({...request,playbackRate:0.2},sender);
 check(lowSpeed.ok && lowSpeed.syncMode==='media-element-fallback' && v.playbackRate===0.2 && p.nativeSpeed===0.25,'low speed fallback accepted');
 p.setPlaybackRate(1.4);
 p.classList.add('ad-showing');check(!(await testBackgroundListener(request,sender)).ok,'native speed bridge rejects ads');p.classList.remove('ad-showing');await settle();
 // 本物の content → background → ジョブ取得 → 結果描画まで通す。
 // 字幕取得済みキャッシュと native 通信だけを fixture で準備する。
 Object.defineProperty(v,'readyState',{get:()=>4,configurable:true});Object.defineProperty(v,'duration',{get:()=>60,configurable:true});
 rememberTranscript('abcdefghijk',{ok:true,text:Array.from({length:12},(_,i)=>'['+'0:'+String(i*5).padStart(2,'0')+'] 字幕の重要な説明と具体例を十分な文字数で記述しています。').join('\\n')});
 window.testLogStall=true;
 const summaryButton=document.querySelector('#youyaku-watch-button');summaryButton.click();
 await new Promise(r=>setTimeout(r,3500));
 check(document.querySelector('#youyaku-panel').textContent.includes('正常に要約できました。') && !summaryButton.disabled,'summary completes despite stalled diagnostic storage');
 check(nativeSummaryCalls===1,'one native request per summary');
 // 埋め込み表示は動画固定中も説明欄の後・コメントの前にあり、本文だけの
 // スクロールや外側クリックによる消失を起こさない。
 const panel=document.querySelector('#youyaku-panel'),metadata=document.querySelector('ytd-watch-metadata'),comments=document.querySelector('#comments');
 check(panel.previousElementSibling===metadata && panel.nextElementSibling===comments,'summary sits between metadata and comments');
 check(panel.getAttribute('role')==='region' && getComputedStyle(panel).position==='relative','summary is an inline region');
 check(getComputedStyle(panel.querySelector('.youyaku-body')).overflowY==='visible','summary uses page scrolling');
 comments.click();check(panel.style.display==='flex','outside clicks keep inline summary visible');
 check(getComputedStyle(panel.querySelector('.youyaku-header')).position==='sticky','inline header retains actions while scrolling');
 const parent=panel.parentElement;
 panel.remove();await new Promise(r=>setTimeout(r,80));
 check(panel.isConnected && panel.previousElementSibling===metadata,'removed summary is restored without losing result');
 // 実YouTubeで観測した#below > .box形式へ切替え、箱の間へ再配置する。
 const below=document.createElement('div');below.id='below';
 const descriptionBox=document.createElement('div'),commentsBox=document.createElement('div');
 descriptionBox.className=commentsBox.className='box';
 parent.append(below);descriptionBox.append(metadata);commentsBox.append(comments);below.append(descriptionBox,commentsBox);
 await new Promise(r=>setTimeout(r,80));
 check(panel.parentElement===below && panel.previousElementSibling===descriptionBox && panel.nextElementSibling===commentsBox,'boxed YouTube layout places panel between description and comments boxes');
 commentsBox.remove();await new Promise(r=>setTimeout(r,80));
 check(panel.isConnected && panel.textContent.includes('正常に要約できました。'),'comments disabled does not remove summary');
 below.append(commentsBox);
 panel.querySelector('.youyaku-close').click();await new Promise(r=>setTimeout(r,80));
 check(panel.style.display==='none','close stays closed after placement observer');
 showPanel({ok:true,text:JSON.stringify({summary:'再表示',key_points:[],conclusion:'確認'})},{button:summaryButton,videoId:'abcdefghijk'});
 check(panel.style.display==='flex' && document.querySelectorAll('#youyaku-panel').length===1,'summary can reopen without duplicates');
 const oldSend=browser.runtime.sendMessage,oldSendSummary=sendSummaryMessage;
 browser.runtime.sendMessage=request=>request.type==='summarize'?new Promise(()=>{}):oldSend(request);
 sendSummaryMessage=message=>oldSendSummary(message,30);
 await requestSummaryRefresh({button:summaryButton,videoId:'abcdefghijk',transcript:'[0:00] 字幕',compressionRatio:5});
 check(!summaryButton.disabled && document.querySelector('#youyaku-panel').textContent.includes('応答がありません'),'stalled messaging releases button and shows error');
 browser.runtime.sendMessage=request=>request.type==='summarize'?Promise.resolve({ok:false,errorKind:'pending',jobId:'stalled'}):request.type==='getSummaryJob'?new Promise(()=>{}):oldSend(request);
 await requestSummaryRefresh({button:summaryButton,videoId:'abcdefghijk',transcript:'[0:00] 字幕',compressionRatio:5});
 check(!summaryButton.disabled && document.querySelector('#youyaku-panel').textContent.includes('応答がありません'),'stalled job polling also releases button');
 browser.runtime.sendMessage=oldSend;sendSummaryMessage=oldSendSummary;window.testLogStall=false;
 document.querySelector('#youyaku-panel').style.display='none';testRequests.length=0;
 w.setAttribute('fullscreen','');await settle();check(!document.documentElement.classList.contains('youyaku-split-view'),'fullscreen suspends split');
 w.removeAttribute('fullscreen');await settle();check(document.documentElement.classList.contains('youyaku-split-view'),'fullscreen exit restores split');
 document.querySelector('.youyaku-split-toggle').click();await settle();check(!testSettings.splitPlayerView && !document.documentElement.classList.contains('youyaku-split-view'),'split toggle persists');
 await browser.storage.local.set({splitPlayerView:true,defaultPlaybackSpeed:2,wheelPlaybackControls:false});await settle();
 check(v.playbackRate===2 && document.documentElement.classList.contains('youyaku-split-view'),'settings update active video');
 check(!wheel(p,80,0),'wheel can be disabled');
 p.classList.add('ad-showing');await settle();const before=v.playbackRate;click('speed-up');check(v.playbackRate===before,'ads block speed buttons');
 v.playbackRate=1;p.classList.remove('ad-showing');await settle();check(v.playbackRate===2,'speed restored after ad');
 // URLとwatch属性だけ先に更新され、内部playerが旧動画を約1.4秒返す実際のSPA競合を再現する。
 await browser.storage.local.set({wheelPlaybackControls:true});
 window.dispatchEvent(new Event('yt-navigate-start'));history.pushState({},'', '/watch?v=lmnopqrstuv');w.setAttribute('video-id','lmnopqrstuv');window.dispatchEvent(new Event('yt-navigate-finish'));
 check(!document.querySelector('#youyaku-panel'),'SPA navigation removes previous video summary');
 // 実ページで観測された通り、sender.urlとgetVideoData()は旧動画のまま固定する。
 window.testSenderUrlOverride='/watch?v=abcdefghijk';
 await new Promise(r=>setTimeout(r,100));
 check(wheel(p,0,80),'volume wheel is accepted while internal player still has old video');
 await new Promise(r=>setTimeout(r,2800));
 check(document.querySelectorAll('#youyaku-watch-toolbar').length===1 && v.playbackRate===2,'SPA video reuse and no duplicate toolbar');
 check(p.currentVideoId!=='lmnopqrstuv','fixture keeps stale internal video ID');
 check(p.nativeVolume===1 && p.dataset.sliderVolume==='1','stale sender URL and player ID do not block native volume and slider sync');
 check(!document.querySelector('.youyaku-speed-status').textContent.includes('失敗') && !document.querySelector('.youyaku-volume-status').textContent.includes('失敗'),'live page validation avoids false playback-setting error');
 window.dispatchEvent(new Event('pagehide'));window.dispatchEvent(new Event('pageshow'));await settle();
 check(document.querySelectorAll('#youyaku-watch-toolbar').length===1 && document.documentElement.classList.contains('youyaku-split-view'),'page cache restore recreates controls');
 const replacement=document.createElement('video');v.replaceWith(replacement);await settle();check(replacement.playbackRate===2,'replacement video receives default');
 window.dispatchEvent(new Event('yt-navigate-start'));history.pushState({},'', '/');window.dispatchEvent(new Event('yt-navigate-finish'));await settle();
 check(!document.querySelector('#youyaku-watch-toolbar') && !document.documentElement.classList.contains('youyaku-split-view'),'leaving watch restores page');
 // Homeから次の動画へ移った直後は、URLだけが先に切り替わり、watch DOMの
 // video-idが旧動画のまま約1秒残ることがある。このとき一度だけの探索では
 // ツールバーだけが復元され、速度・音量が永久に「動画を準備中」になっていた。
 window.dispatchEvent(new Event('yt-navigate-start'));
 history.pushState({},'', '/watch?v=zyxwvutsrqp');
 p.currentVideoId='zyxwvutsrqp';
 window.testSenderUrlOverride='/watch?v=zyxwvutsrqp';
 window.dispatchEvent(new Event('yt-navigate-finish'));
 await new Promise(r=>setTimeout(r,800));
 w.setAttribute('video-id','zyxwvutsrqp');
 await new Promise(r=>setTimeout(r,1800));
 check(document.querySelectorAll('#youyaku-watch-toolbar').length===1,'late watch DOM still creates one toolbar');
 check(!document.querySelector('.youyaku-speed-status').textContent.includes('準備中') && !document.querySelector('.youyaku-volume-status').textContent.includes('準備中'),'home-to-watch late DOM convergence restores playback controls');
 check(!testRequests.some(r=>r.type==='summarize' || r.type==='startSummaryJob'),'no summary request from playback controls');
 return {passed};
})()`));
        await browser(["open", `${base}/watch?v=abcdefghijk`]);
        await browser(["wait", "--fn", "document.documentElement.classList.contains('youyaku-split-view')"]);
        console.log(await browser(["eval", "--stdin"], `
(async()=>{
 const wait=ms=>new Promise(r=>setTimeout(r,ms)),toggle=document.querySelector('.youyaku-split-toggle');
 toggle.click();await wait(150);
 const button=document.querySelector('.ytp-size-button'),original=button.onclick;button.onclick=()=>{};
 toggle.click();await wait(2800);
 if(document.documentElement.classList.contains('youyaku-split-view') || !toggle.title.includes('開始できません'))throw new Error('unsafe pin on theater failure');
 button.onclick=original;toggle.click();await wait(200);
 if(!document.documentElement.classList.contains('youyaku-split-view') || document.querySelector('#movie_player').closest('#columns'))throw new Error('pin retry failed');
 return 'theater transition failure: no fixed CSS, error displayed, retry recovered';
})()`));
        await browser(["open", `${base}/popup.html`]);
        await browser(["wait", "--fn", "document.querySelector('#default-playback-speed').value === '1.5'"]);
        console.log(await browser(["eval", "--stdin"], `
(async()=>{document.querySelector('#default-playback-speed').value='2.3';document.querySelector('#playback-wheel-sensitivity').value='1.75';document.querySelector('#volume-wheel-sensitivity').value='3.25';document.querySelector('#split-player-view').checked=false;document.querySelector('#save-settings').click();await new Promise(r=>setTimeout(r,100));if(testSettings.defaultPlaybackSpeed!==2.3 || testSettings.playbackWheelSensitivity!==1.75 || testSettings.volumeWheelSensitivity!==3.25 || testSettings.splitPlayerView!==false)throw new Error('popup persistence');if(!document.querySelector('#api-key') || document.querySelector('#api-key').closest('.debug-only'))throw new Error('API key must be normally visible');return 'popup persistence and visible API key: ok'})()`));
    } finally {
        await browser(["close"]).catch(() => {});
        server.close();
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
