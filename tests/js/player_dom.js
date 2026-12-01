/* ==========================================================================
   DailyLingo — 朗读高亮的真实 DOM 测试（jsdom）
   用法：node player_dom.js <article.html> <audio-player.js>
   输出：一行 JSON，形如 {"sentenceCount": 3, "at05": 0, ...}

   音频用替身（jsdom 不解码 WAV、也不能真的出声）：只记录事件监听，
   由测试手动推进 currentTime 并派发 timeupdate，验证「高亮跟着时间走」。

   jsdom 只是开发期的临时依赖（不随站点发布）；tests/test_player_dom.py 找不到
   jsdom 时会自动跳过本脚本对应的测试，因此 pytest 仍可在纯净环境跑通。
   ========================================================================== */

'use strict';

const fs = require('fs');
const { JSDOM } = require('jsdom');

const PAGE = process.argv[2];
const SCRIPT = process.argv[3];
const MAIN = process.argv[4] || null; // 可选：main.js，用来验证「设置真的能关掉循环」
const html = fs.readFileSync(PAGE, 'utf8');
const source = fs.readFileSync(SCRIPT, 'utf8');
const mainSource = MAIN ? fs.readFileSync(MAIN, 'utf8') : null;

const LOOP_KEY = 'dailylingo_audio_loop_v1';

const out = { errors: [] };
/* 记录 scrollIntoView 调用：用来验证「页面语音跟随」开关真的在管滚动 */
const scrollLog = [];

function fakeAudio() {
  const listeners = {};
  const audio = {
    currentTime: 0,
    duration: 0,
    paused: true,
    ended: false,
    volume: 1,
    playbackRate: 1,
    preload: '',
    src: '',
    buffered: { length: 0, end: function () { return 0; } },
    addEventListener: function (type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    removeEventListener: function () {},
    play: function () {
      audio.paused = false;
      emit('play');
      return Promise.resolve();
    },
    pause: function () {
      audio.paused = true;
      emit('pause');
    }
  };

  function emit(type) {
    (listeners[type] || []).forEach(function (fn) {
      try {
        fn({ type: type });
      } catch (err) {
        out.errors.push(type + ': ' + err.message);
      }
    });
  }

  audio.emit = emit;
  return audio;
}

async function boot(options) {
  const opts = options || {};
  const dom = new JSDOM(html, {
    url: 'https://example.test/src/page.html',
    runScripts: 'outside-only'
  });
  const w = dom.window;
  const audio = fakeAudio();
  w.Audio = function () {
    return audio;
  };
  // jsdom 不实现滚动：自己记一笔，方便断言「有没有滚」
  w.Element.prototype.scrollIntoView = function () {
    scrollLog.push(this.getAttribute('data-start'));
  };
  if (opts.loopOff) {
    w.localStorage.setItem(LOOP_KEY, '0'); // 等同用户在首页把开关关掉
  }
  if (opts.main) {
    w.eval(opts.main); // 真实页面上 main.js 先于播放器执行
  }
  w.eval(source);
  // 收集收听进度上报：文章页的自动完成只认这个事件，循环重播不能把它吞掉
  const listens = [];
  w.document.addEventListener('dailylingo:listen', function (event) {
    listens.push(event.detail || {});
  });
  // 真实浏览器里 audio-player.js 以 defer 执行：解析完成、load 之前
  await new Promise(function (resolve) {
    if (w.document.readyState === 'complete') {
      resolve();
    } else {
      w.addEventListener('load', resolve);
    }
  });
  return { w: w, audio: audio, listens: listens };
}

function activeIndex(w) {
  const spans = Array.prototype.slice.call(w.document.querySelectorAll('[data-start]'));
  const active = w.document.querySelector('.sentence.is-active');
  return active ? spans.indexOf(active) : -1;
}

(async function () {
  const env = await boot();
  const w = env.w;
  const audio = env.audio;
  const spans = Array.prototype.slice.call(w.document.querySelectorAll('[data-start]'));

  out.sentenceCount = spans.length;
  out.beforePlay = activeIndex(w); // 播放前不应有任何高亮

  audio.duration = parseFloat(spans[spans.length - 1].getAttribute('data-end'));
  audio.emit('loadedmetadata');

  // 播放中：时间推进 → 高亮跟着走
  audio.paused = false;
  audio.currentTime = 0.5;
  audio.emit('timeupdate');
  out.at05 = activeIndex(w);
  audio.currentTime = 2.0;
  audio.emit('timeupdate');
  out.at20 = activeIndex(w);
  audio.currentTime = 4.0;
  audio.emit('timeupdate');
  out.at40 = activeIndex(w);
  out.beforePlayStillNone = out.beforePlay === -1;

  // 点句子 → 从该句开头播放（这就是「联动」的另一半）
  spans[2].dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  out.afterClick = { time: audio.currentTime, active: activeIndex(w) };
  out.clickStart = parseFloat(spans[2].getAttribute('data-start'));
  out.clickedAndPlaying = audio.paused === false;

  // 选中文字后点击不应跳转（否则想复制一段就变成跳转）
  const before = audio.currentTime;
  w.getSelection = function () {
    return { toString: function () { return 'selected text'; } };
  };
  spans[0].dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  out.selectionGuard = { time: audio.currentTime, unchanged: audio.currentTime === before };
  delete w.getSelection;

  // 键盘快退（进度条聚焦时 ←）：高亮要跟着回退，不能留在旧句子
  const track = w.document.querySelector('[data-action="seek"]');
  track.focus();
  const backBefore = audio.currentTime;
  track.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  out.seekBack = {
    before: backBefore,
    after: audio.currentTime,
    active: activeIndex(w)
  };

  // 高亮只应有一个
  out.activeCount = w.document.querySelectorAll('.sentence.is-active').length;

  /* 进度条：只接受「点一下」，不做实时拖动。
     jsdom 不做布局，getBoundingClientRect 全是 0，先塞一个固定矩形让比例换算可算。 */
  const rect = { left: 100, width: 200, top: 0, right: 300, bottom: 5, height: 5 };
  track.getBoundingClientRect = function () { return rect; };
  track.dispatchEvent(new w.MouseEvent('click', { bubbles: true, clientX: 200 }));
  out.trackClick = { time: audio.currentTime, expected: audio.duration * 0.5 };
  // 指针按下 / 移动 / 抬起都不该改变位置（旧实现是拖动跳转）
  const afterClickTime = audio.currentTime;
  track.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, clientX: 100 }));
  track.dispatchEvent(new w.MouseEvent('pointermove', { bubbles: true, clientX: 290 }));
  track.dispatchEvent(new w.MouseEvent('pointerup', { bubbles: true, clientX: 290 }));
  out.trackDragIgnored = { time: audio.currentTime, unchanged: audio.currentTime === afterClickTime };

  // 把当前句挪回第一句：下面的「语音跟随」要从确定状态出发，否则换句被判成「没换」
  audio.currentTime = 0;
  audio.emit('timeupdate');

  /* 「页面语音跟随」：上面所有时间推进都没开过开关（main.js 未加载 ⇒ 视为关闭），
     因此一次都不该滚动；把开关置为开启后才允许滚，再关掉又要停。 */
  out.scrollWhileDefault = scrollLog.length;
  w.DailyLingo = { readingFollow: { enabled: function () { return true; } } };
  audio.currentTime = 2.0; // 换到第 2 句（此时当前句还停在第 1 句）
  audio.emit('timeupdate');
  out.scrollAfterEnable = {
    calls: scrollLog.length,
    last: scrollLog[scrollLog.length - 1]
  };
  w.DailyLingo = { readingFollow: { enabled: function () { return false; } } };
  audio.currentTime = 4.0;
  audio.emit('timeupdate');
  out.scrollAfterDisable = scrollLog.length;
  out.highlightStillFollows = activeIndex(w);

  /* 「播完循环播放」：设置模块缺失时按默认值走 —— 必须回到开头继续播，
     而不是停在结尾。播到结尾用替身手动派发 ended（真实浏览器同样会触发）。 */
  const stateText = function () {
    const el = w.document.querySelector('[data-role="state"]');
    return el ? el.textContent : null;
  };
  const finishOneRound = function () {
    audio.ended = true;
    audio.paused = true;
    audio.currentTime = audio.duration;
    audio.emit('ended');
  };

  w.DailyLingo = {}; // 没有 audioLoop ⇒ 用默认值（循环）
  const endedReportsBefore = env.listens.filter(function (e) { return e.ended; }).length;
  finishOneRound();
  out.loopByDefault = {
    time: audio.currentTime,
    playing: audio.paused === false,
    state: stateText(),
    highlight: activeIndex(w),
  };
  // 循环重播不许把「这一轮听完了」的上报吞掉（文章页的自动完成只认它）
  out.loopStillReportsEnded = {
    before: endedReportsBefore,
    after: env.listens.filter(function (e) { return e.ended; }).length,
  };

  w.DailyLingo = { audioLoop: { enabled: function () { return false; } } };
  finishOneRound();
  out.loopTurnedOff = {
    time: audio.currentTime,
    playing: audio.paused === false,
    state: stateText(),
  };

  /* 端到端：不手搓 DailyLingo，而是预置存储位 + 真实 main.js ——
     「首页把开关关掉」这条链路必须真的让文章页不再循环。 */
  if (mainSource) {
    const env2 = await boot({ main: mainSource, loopOff: true });
    const a2 = env2.audio;
    const spans2 = Array.prototype.slice.call(env2.w.document.querySelectorAll('[data-start]'));
    a2.duration = parseFloat(spans2[spans2.length - 1].getAttribute('data-end'));
    a2.emit('loadedmetadata');
    a2.ended = true;
    a2.paused = true;
    a2.currentTime = a2.duration;
    a2.emit('ended');
    out.loopOffThroughMain = {
      apiSaysOff: env2.w.DailyLingo.audioLoop.enabled() === false,
      time: a2.currentTime,
      playing: a2.paused === false,
      state: (function () {
        const el = env2.w.document.querySelector('[data-role="state"]');
        return el ? el.textContent : null;
      })(),
    };
    env2.w.close();
  }

  process.stdout.write(JSON.stringify(out));
})();
