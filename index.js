/**
 * Gopeed 扩展：Telegram 消息链接 -> 媒体/文件直链
 *
 * 两条解析路径：
 *   1) web  ：请求 t.me/<channel>/<id>?embed=1&mode=tme 嵌入页，抓 <video>/<audio>
 *             与 tgme_widget_message_photo_wrap 的 background-image，免登录、零配置。
 *   2) bot  ：配置了 Bot Token + Chat ID 时，用 forwardMessage 拿到消息的 file_id，
 *             再 getFile 得到直链，可覆盖文档、音频、动画、贴纸与 /c/ 私有频道。
 *
 * 运行环境：goja（纯 JS 模式，零依赖，只使用 Gopeed 提供的 fetch / gopeed.* API）
 * 注意：manifest.json 里必须同时注册 onResolve 与 onStart 两条脚本入口，
 *       否则这里注册的 onStart 回调不会被 Gopeed 调用（直链刷新会失效）。
 */
(function () {
  'use strict';

  var DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  var OFFICIAL_BOT_API = 'https://api.telegram.org';
  var MAX_BOT_FILE = 20 * 1024 * 1024; // 官方 Bot API getFile 限制 20MB；自建 --local 服务器可解除
  var SRC_PREFIX = 'tg:src:';
  var BOT_PREFIX = 'tg:bot:';
  var BOT_URL_PREFIX = 'tg:boturl:';

  // ---------------------------------------------------------------- utils

  function log(level, msg) {
    try { gopeed.logger[level]('[telegram] ' + msg); } catch (e) { /* noop */ }
  }

  /**
   * 构造用户可见的错误：Gopeed 只把 MessageError 作为解析错误展示给用户；
   * 抛普通 Error 会被宿主忽略并继续按普通 HTTP 链接下载（结果把 t.me 网页存成 html 文件）。
   */
  function fail(msg) {
    try {
      if (typeof MessageError === 'function') return new MessageError(msg);
    } catch (e) { /* noop */ }
    return new Error(msg);
  }

  function setting(name, fallback) {
    try {
      var v = gopeed.settings ? gopeed.settings[name] : undefined;
      return (v === undefined || v === null || v === '') ? fallback : v;
    } catch (e) { return fallback; }
  }

  function ua() { return setting('ua', DEFAULT_UA); }
  function mode() { return setting('mode', 'auto'); }
  function token() { return String(setting('botToken', '')).trim(); }
  function chatId() { return String(setting('chatId', '')).trim(); }
  function botBase() { return String(setting('botApiBase', OFFICIAL_BOT_API)).replace(/\/+$/, ''); }
  // 自建 --local Bot API 服务器的「Bot 文件目录」对应的静态 HTTP 服务地址（可选）
  function fileBase() { return String(setting('fileBase', '')).trim().replace(/\/+$/, ''); }

  // 把 Bot Token 从任何要展示/记录的文本里抹掉
  function maskSecret(s) {
    s = String(s === undefined || s === null ? '' : s);
    try {
      var t = token();
      if (t) s = s.split(t).join('***').split(encodeURIComponent(t)).join('***');
    } catch (e) { /* noop */ }
    return s.replace(/bot\d+:[A-Za-z0-9_-]{10,}/g, 'bot***')
      // 自建服务器 --local 模式下返回的本地路径里，Bot 目录名可能是 123456:xxx 或 Windows 上的 123456~xxx
      .replace(/\b\d{5,}[~:][A-Za-z0-9_-]{20,}\b/g, '***');
  }

  function codePointChar(cp) {
    if (cp > 0xffff && typeof String.fromCodePoint === 'function') return String.fromCodePoint(cp);
    return String.fromCharCode(cp);
  }

  function decodeEntities(s) {
    return String(s)
      .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&nbsp;/gi, ' ')
      .replace(/&#x([0-9a-f]+);/gi, function (_, n) { return codePointChar(parseInt(n, 16)); })
      .replace(/&#(\d+);/g, function (_, n) { return codePointChar(parseInt(n, 10)); });
  }

  function stripTags(s) {
    return decodeEntities(String(s).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ''));
  }

  function safeName(s, max) {
    s = stripTags(s).replace(/[\r\n\t]+/g, ' ')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ').trim().replace(/\.+$/, '');
    if (s.length > max) s = s.slice(0, max).trim();
    return s;
  }

  function mimeExt(mime, kind) {
    var m = /^[a-z0-9.+-]+\/([a-z0-9.+-]+)/i.exec(mime || '');
    var sub = m ? m[1].toLowerCase() : '';
    var map = {
      jpeg: 'jpg', 'x-jpeg': 'jpg', png: 'png', webp: 'webp', gif: 'gif',
      mpeg: 'mp3', 'x-m4a': 'm4a', mp4: 'mp4', 'x-matroska': 'mkv',
      'x-msvideo': 'avi', quicktime: 'mov', ogg: 'ogg', 'x-opus+ogg': 'ogg',
      pdf: 'pdf', zip: 'zip', 'x-zip-compressed': 'zip', 'x-7z-compressed': '7z',
      'x-rar-compressed': 'rar', 'vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
      'msword': 'doc', 'vnd.rar': 'rar', 'x-bzip2': 'bz2', 'x-tar': 'tar',
      'x-gzip': 'gz', 'octet-stream': ''
    };
    if (map[sub] !== undefined && map[sub]) return '.' + map[sub];
    if (sub && /^[a-z0-9]{1,8}$/.test(sub)) return '.' + sub.replace(/^x-/, '');
    return ({ video: '.mp4', voice: '.ogg', audio: '.mp3', photo: '.jpg', animation: '.mp4', video_note: '.mp4', sticker: '.webp', document: '.bin' })[kind] || '.bin';
  }

  function extOf(url, kind) {
    var path = String(url).split('?')[0].split('#')[0];
    var m = /\.([a-z0-9]{1,6})$/i.exec(path);
    if (m) return '.' + m[1].toLowerCase();
    return mimeExt('', kind);
  }

  function stripToken(url) {
    var s = String(url).replace(/([?&])token=[^&#]*/gi, '');
    // token 是第一个参数时，删除后剩下的 &x=1 需要补回 ?
    var q = s.indexOf('?'), amp = s.indexOf('&');
    if (amp !== -1 && (q === -1 || amp < q)) s = s.slice(0, amp) + '?' + s.slice(amp + 1);
    return s.replace(/\?$/, '');
  }

  // 从带 background-image:url('...') 的标签里取出图片地址
  function extractBgUrl(tagHtml) {
    var bm = /background-image:\s*url\('([^']+)'\)/i.exec(tagHtml) ||
             /background-image:\s*url\("([^"]+)"\)/i.exec(tagHtml) ||
             /background-image:\s*url\(([^)'"]+)\)/i.exec(tagHtml);
    return bm ? decodeEntities(bm[1].trim()) : '';
  }

  /**
   * 归一化链接：
   *   https://t.me/channel/123            -> 公开消息
   *   https://t.me/s/channel/123          -> 公开消息（预览页形式）
   *   https://t.me/c/1234567890/123       -> 私有频道/群组（仅 Bot 模式）
   *   带 ?embed=1 / ?single / ?comment= / ?thread= 等参数均忽略
   */
  function parseLink(raw) {
    var m = /^https?:\/\/(?:t|telegram)\.me\/(?:s\/)?(c\/)?([^/?#]+)\/(\d+)/i.exec(String(raw).trim());
    if (!m) return null;
    var privateChat = !!m[1];
    var part = m[2];
    var num = part.replace(/^-100/, '').replace(/^-/, '');
    return {
      privateChat: privateChat,
      channel: part,
      msgId: m[3],
      // Bot API 的 from_chat_id：私有频道补 -100 前缀，公开频道用 @username
      chat: privateChat ? '-100' + num : '@' + part,
      embedUrl: privateChat ? '' : 'https://t.me/' + part + '/' + m[3] + '?embed=1&mode=tme'
    };
  }

  // 抓消息文案：按 <div> 嵌套深度配对闭合标签，避免文案里嵌套 div 时被截断
  function extractCaption(html) {
    var m = /<div[^>]*class="[^"]*tgme_widget_message_text[^"]*"[^>]*>/i.exec(html);
    if (!m) return '';
    var start = m.index + m[0].length;
    var depth = 1;
    var re = /<div\b[^>]*>|<\/div>/gi;
    re.lastIndex = start;
    var mm;
    while ((mm = re.exec(html)) !== null) {
      if (/^<\/div/i.test(mm[0])) {
        depth--;
        if (depth === 0) return stripTags(html.slice(start, mm.index));
      } else {
        depth++;
      }
    }
    return stripTags(html.slice(start, Math.min(start + 2000, html.length)));
  }

  function extractDate(html) {
    var m = /<time[^>]*datetime="([^"]+)"/i.exec(html);
    return m ? m[1].slice(0, 10).replace(/:/g, '-') : '';
  }

  // 把媒体项列表组装成 Gopeed 的 files 结构
  function buildFiles(items, caption, date, base) {
    var files = [], seen = {}, multi = items.length > 1, seq = 0;
    var label = safeName(caption || '', 40);
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it.url || seen[it.url]) continue;
      seen[it.url] = 1;
      seq++;
      var stem = [date, base, label].filter(Boolean).join('_');
      if (!stem) stem = 'telegram_media';
      var name;
      if (it.name) {
        name = safeName(it.name, 120);
        if (!/\.[a-z0-9]{1,6}$/i.test(name)) name += extOf(it.url, it.kind);
      } else {
        name = stem + (multi ? '_' + seq : '') + extOf(it.url, it.kind);
      }
      var f = { name: name, req: { url: it.url } };
      if (it.size) f.size = it.size;
      files.push(f);
    }
    return files;
  }

  function rememberSources(files, sourceUrl) {
    try {
      for (var i = 0; i < files.length; i++) {
        var u = files[i].req.url;
        if (/cdn\d*\.(?:telesco\.pe|telegram-cdn\.org)/i.test(u)) {
          gopeed.storage.set(SRC_PREFIX + stripToken(u), sourceUrl);
        }
      }
    } catch (e) { log('debug', '记录直链来源失败: ' + maskSecret(e.message)); }
  }

  function rememberBotSource(filePath, fileId) {
    try {
      if (filePath && fileId) gopeed.storage.set(BOT_PREFIX + filePath, fileId);
    } catch (e) { log('debug', '记录 Bot 文件来源失败: ' + maskSecret(e.message)); }
  }

  // 记录最终生成的下载直链 -> file_id，供 onStart 刷新任意形式的 Bot 文件直链（含本地文件服务的 URL）
  function rememberBotUrl(url, fileId) {
    try {
      if (url && fileId) gopeed.storage.set(BOT_URL_PREFIX + url, fileId);
    } catch (e) { log('debug', '记录 Bot 直链来源失败: ' + maskSecret(e.message)); }
  }

  function isAbsFilePath(p) { return /^(?:[A-Za-z]:[\\/]|\/)/.test(String(p || '')); }

  function encodePathSegments(segs) {
    var out = [];
    for (var i = 0; i < segs.length; i++) {
      if (segs[i]) out.push(encodeURIComponent(segs[i]));
    }
    return out.join('/');
  }

  /**
   * 从 --local 模式 getFile 返回的本地绝对路径里，截出 Bot 文件目录之后的相对路径：
   *   Linux:   /var/lib/telegram-bot-api/123:ABC/documents/file_1.mp4 -> documents/file_1.mp4
   *   Windows: C:\tba\123~ABC\documents\file_1.mp4                   -> documents/file_1.mp4
   * 找不到 Bot 目录（<botid> 后跟 : 或 ~ 的目录名）时返回空串。
   */
  function botRelativePath(absPath) {
    var parts = String(absPath || '').replace(/\\/g, '/').split('/');
    var t = token(), tid = t.split(':')[0];
    var cands = [t, t.replace(/:/g, '~'), t.replace(/:/g, '_')];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg) continue;
      if (cands.indexOf(seg) !== -1) return parts.slice(i + 1).join('/');
      if (tid && seg.length > tid.length + 1 &&
          (seg.indexOf(tid + '~') === 0 || seg.indexOf(tid + ':') === 0 || seg.indexOf(tid + '_') === 0)) {
        return parts.slice(i + 1).join('/');
      }
    }
    return '';
  }

  /**
   * 根据 getFile 的 file_path 生成可下载的 HTTP 直链：
   *   - 填了「本地文件 HTTP 地址」：把 file_path（绝对本地路径取 Bot 目录之后的相对部分）拼到该地址后；
   *   - 没填：官方 Bot API 走 <botApiBase>/file/bot<token>/<file_path>；
   *     若此时拿到的是绝对本地路径（说明自建服务器开了 --local），提示如何配置本地文件服务。
   */
  function botFileUrl(filePath) {
    var fp = String(filePath || '');
    var base = fileBase();
    if (base) {
      var rel = isAbsFilePath(fp) ? botRelativePath(fp) : fp;
      rel = rel.replace(/\\/g, '/');
      if (!rel) {
        throw fail('无法从自建 Bot API 返回的路径中定位 Bot 文件目录（' + maskSecret(fp) + '）。请确认该文件位于此 Bot 的服务器数据目录下。');
      }
      return base + '/' + encodePathSegments(rel.split('/'));
    }
    if (isAbsFilePath(fp)) {
      throw fail('自建 Bot API 服务器以 --local 模式运行，getFile 返回的是服务器本地路径（' + maskSecret(fp) + '），扩展无法直接通过 HTTP 下载。请把该 Bot 的数据目录（--dir 下以机器人 ID 开头的文件夹，如 123456~ABC… 或 123456:ABC…）用静态 HTTP 服务暴露，并在扩展设置填写「本地文件 HTTP 地址」，例如 http://127.0.0.1:8082 。');
    }
    return botBase() + '/file/bot' + token() + '/' + fp;
  }

  // 解析 Bot 文件直链：<base>/file/bot<token>/<file_path>（允许 base 带子路径）
  function parseBotFileUrl(raw) {
    var s = String(raw).split('?')[0].split('#')[0];
    var marker = '/file/bot';
    var idx = s.lastIndexOf(marker);
    if (idx <= 0) return null;
    var base = s.slice(0, idx);
    var rest = s.slice(idx + marker.length);
    var slash = rest.indexOf('/');
    if (slash <= 0 || slash === rest.length - 1) return null;
    return { base: base, urlToken: rest.slice(0, slash), filePath: rest.slice(slash + 1) };
  }

  // ------------------------------------------------------------ web 模式

  async function resolveWeb(link) {
    if (link.privateChat) {
      throw fail('这是私有频道/群组链接（/c/），Telegram 网页预览不开放。请在扩展设置中填写 Bot Token 与 Chat ID 后使用 Bot 模式（Bot 需是该频道/群组成员，公开频道通常需管理员）。');
    }
    log('debug', '请求嵌入页 ' + link.embedUrl);
    var resp;
    try {
      resp = await fetch(link.embedUrl, {
        headers: { 'User-Agent': ua(), 'Accept': 'text/html,application/xhtml+xml,*/*' },
        redirect: 'follow'
      });
    } catch (e) {
      throw fail('请求 Telegram 嵌入页失败：' + maskSecret(e && e.message ? e.message : e) + '。国内网络请在 Gopeed 设置中配置代理。');
    }
    var html = '';
    try { html = await resp.text(); } catch (e) { /* noop */ }
    if ((resp.status && resp.status >= 400) || !html) {
      throw fail('获取 Telegram 嵌入页失败（HTTP ' + (resp.status || '?') + '）。国内网络请在 Gopeed 设置中配置代理。');
    }

    // 页面可能部分受限（出现“Please open Telegram to view this post”），但仍可能带有可抓的媒体（如链接预览视频），
    // 所以先正常提取，提取不到再按提示给出针对性报错。
    var gated = /Please open Telegram to view this post|Preview is not available/i.test(html);
    var items = [], m, lowerHtml = html.toLowerCase();

    // 视频、语音/音频：<video src=...>、<audio src=...>，兼容 <video><source src=...></video>
    var tagRe = /<(video|audio)\b([^>]*)>/gi;
    while ((m = tagRe.exec(html)) !== null) {
      var tag = m[1].toLowerCase();
      var attrs = m[2] || '';
      // (?:^|\s) 避免把 data-src 当成 src；兼容单/双引号
      var sm = /(?:^|\s)src="([^"]+)"/i.exec(attrs) || /(?:^|\s)src='([^']+)'/i.exec(attrs);
      var u = sm ? decodeEntities(sm[1]) : '';
      if (!u || !/^https?:\/\//i.test(u)) {
        var closeIdx = lowerHtml.indexOf('</' + tag + '>', tagRe.lastIndex);
        var segEnd = closeIdx === -1 ? Math.min(html.length, tagRe.lastIndex + 1200) : closeIdx;
        var seg = html.slice(m.index, segEnd);
        var srcm = /<source\b[^>]*?\ssrc="([^"]+)"/i.exec(seg) || /<source\b[^>]*?\ssrc='([^']+)'/i.exec(seg);
        u = srcm ? decodeEntities(srcm[1]) : '';
      }
      if (!u || !/^https?:\/\//i.test(u)) continue;
      items.push({ url: u, kind: tag === 'audio' ? 'audio' : 'video', pos: m.index });
    }

    // 图片（含相册多图）：<a class="... tgme_widget_message_photo_wrap ..." style="background-image:url('...')">
    var aRe = /<a\b[^>]*tgme_widget_message_photo_wrap[^>]*>/gi;
    while ((m = aRe.exec(html)) !== null) {
      var pu = extractBgUrl(m[0]);
      if (!pu || !/^https?:\/\//i.test(pu)) continue;
      items.push({ url: pu, kind: 'photo', pos: m.index });
    }

    // 视频缩略图（可选；页面受限时跳过，避免把封面图当成视频交付）
    if (!gated && (setting('downloadThumb', false) === true || setting('downloadThumb', false) === 'true')) {
      var tRe = /<[a-z][^>]*tgme_widget_message_video_thumb[^>]*>/gi;
      while ((m = tRe.exec(html)) !== null) {
        var tu = extractBgUrl(m[0]);
        if (tu && /^https?:\/\//i.test(tu)) items.push({ url: tu, kind: 'photo', pos: m.index });
      }
    }

    items.sort(function (a, b) { return a.pos - b.pos; });

    if (!items.length) {
      if (gated) {
        throw fail('该消息在 Telegram 网页预览中不提供媒体（页面提示“Please open Telegram to view this post”），常见于视频/文档仅限客户端查看、频道开启内容保护或受限内容。可配置 Bot Token 使用 Bot 模式；Bot 模式仍失败通常是 Bot 无权读取该频道（需为频道管理员或群成员）。');
      }
      if (/tgme_widget_message_error/i.test(html)) {
        throw fail('该消息不存在、已被删除或频道不可访问（Telegram 返回了错误提示）。');
      }
      if (/tgme_widget_message_document|tgme_widget_message_audio|tgme_widget_message_voice_player/i.test(html)) {
        throw fail('网页预览只显示了文件/音频卡片但没有直链，Telegram 不对网页开放这类媒体。请配置 Bot Token 使用 Bot 模式。');
      }
      throw fail('未在该消息的网页预览中找到可下载的媒体直链（可能不含媒体、已删除或预览被关闭）。');
    }

    return buildFiles(items, extractCaption(html), extractDate(html), link.channel + '_' + link.msgId);
  }

  // ------------------------------------------------------------ bot 模式

  async function botCall(method, params) {
    var url = botBase() + '/bot' + token() + '/' + method;
    var resp;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': ua() },
        body: JSON.stringify(params || {}),
        redirect: 'follow'
      });
    } catch (e) {
      // 网络层错误信息可能包含带 token 的 URL，统一打码
      throw fail('Bot API 请求 ' + method + ' 失败：' + maskSecret(e && e.message ? e.message : e) + '（国内网络请配置代理）');
    }
    var text = await resp.text();
    var data;
    try { data = JSON.parse(text); } catch (e) {
      throw fail('Bot API 返回内容无法解析（HTTP ' + (resp.status || '?') + '）。国内网络请配置代理，或检查 Bot API 地址。');
    }
    if (!data.ok) throw fail('Bot API ' + method + ' 失败：' + maskSecret(data.description || text));
    return data.result;
  }

  function pickMedia(msg) {
    var keys = ['document', 'video', 'animation', 'audio', 'voice', 'video_note', 'sticker'];
    for (var i = 0; i < keys.length; i++) {
      if (msg[keys[i]]) return { media: msg[keys[i]], kind: keys[i] };
    }
    if (msg.photo && msg.photo.length) {
      // photo 是不同尺寸的同一张图，取最后一个（最大）
      return { media: msg.photo[msg.photo.length - 1], kind: 'photo' };
    }
    return null;
  }

  async function resolveBot(link) {
    if (!token() || !chatId()) {
      throw fail('Bot 模式需要在扩展设置中同时填写 Bot Token 和转发目标 Chat ID。');
    }
    log('debug', 'forwardMessage from ' + link.chat + ' #' + link.msgId);
    var msg = await botCall('forwardMessage', {
      chat_id: chatId(),
      from_chat_id: link.chat,
      message_id: parseInt(link.msgId, 10),
      disable_notification: true
    });
    var forwardedId = msg && msg.message_id;
    try {
      var picked = pickMedia(msg);
      if (!picked) {
        throw fail('该消息没有可下载的媒体/文件（或 Bot 无权读取该消息：私有频道/群组需 Bot 是成员，公开频道通常需 Bot 是管理员）。');
      }
      var media = picked.media;
      if (media.file_size && media.file_size > MAX_BOT_FILE && botBase() === OFFICIAL_BOT_API) {
        throw fail('文件约 ' + (media.file_size / 1048576).toFixed(1) + ' MB，超过官方 Bot API 的 20MB 下载限制。可选方案：①自建 telegram-bot-api 并以 --local 启动（解除 20MB 限制），在扩展设置填写「Bot API 地址」和「本地文件 HTTP 地址」；②该消息若是公开频道的视频/图片，改用网页预览模式；③在 Telegram 客户端里直接保存。');
      }
      var f;
      try {
        f = await botCall('getFile', { file_id: media.file_id });
      } catch (e) {
        if (/file is too big|too big/i.test(maskSecret(e && e.message ? e.message : e))) {
          throw fail('文件超过当前 Bot API 服务器的下载上限（官方 API 与未加 --local 的自建服务器均为 20MB）。请用 --local 参数启动自建 telegram-bot-api，并在扩展设置填写「Bot API 地址」与「本地文件 HTTP 地址」。');
        }
        throw e;
      }
      if (!f || !f.file_path) throw fail('getFile 未返回 file_path，无法生成下载直链。');
      rememberBotSource(f.file_path, media.file_id);
      var url = botFileUrl(f.file_path);
      rememberBotUrl(url, media.file_id);
      var caption = msg.caption || msg.text || '';
      return buildFiles([{
        url: url, kind: picked.kind, size: media.file_size || f.file_size,
        name: media.file_name || ''
      }], caption, '', link.channel + '_' + link.msgId);
    } finally {
      // 清理转发到目标聊天的副本，避免每次解析都在聊天里留下消息；清理失败不影响下载
      if (forwardedId) {
        try {
          await botCall('deleteMessage', { chat_id: chatId(), message_id: forwardedId });
        } catch (e2) {
          log('debug', '清理转发消息失败（可忽略）: ' + maskSecret(e2.message));
        }
      }
    }
  }

  // ------------------------------------------------------------ 事件钩子

  gopeed.events.onResolve(async (ctx) => {
    var raw = ctx.req && ctx.req.url;
    var link = parseLink(raw);
    if (!link) {
      throw fail('无法识别为 Telegram 消息链接。支持格式：https://t.me/<频道>/<消息ID>、https://t.me/s/<频道>/<ID>、https://t.me/c/<ID>/<消息ID>');
    }

    var m = mode(), files = [], errors = [];
    var botReady = !!(token() && chatId());

    async function runBot() {
      try { return await resolveBot(link); }
      catch (e) {
        errors.push('Bot 模式：' + maskSecret(e.message));
        log('warn', errors[errors.length - 1]);
        return [];
      }
    }
    async function runWeb() {
      try { return await resolveWeb(link); }
      catch (e) {
        errors.push(maskSecret(e.message));
        log('warn', errors[errors.length - 1]);
        return [];
      }
    }

    if (m === 'bot') {
      files = await runBot();
    } else if (m === 'web') {
      files = await runWeb();
    } else {
      // 自动：私有频道只有 Bot 能拿到；公开消息优先网页预览（免配置、无转发副作用），失败再回退 Bot
      if (link.privateChat) {
        files = await runBot();
      } else {
        files = await runWeb();
        if (!files.length && botReady) {
          log('debug', '网页预览未产出文件，回退 Bot 模式');
          files = await runBot();
        }
      }
    }
    if (!files.length) throw fail(errors.join(' / ') || '解析失败：未找到可下载文件。');

    rememberSources(files, raw);
    ctx.res = { name: 'Telegram - ' + link.channel + '/' + link.msgId, files: files };
    log('info', '解析出 ' + files.length + ' 个文件：' + link.channel + '/' + link.msgId);
  });

  /**
   * 下载真正开始前刷新直链：
   *   - CDN 直链（telesco.pe / telegram-cdn.org）：重新抓嵌入页，换上新 token；
   *   - Bot 文件直链（.../file/bot<token>/<file_path>）：重新 getFile 续期。
   * 需要 manifest.json 里有对应的 onStart 脚本入口，否则本回调不会被调用。
   */
  gopeed.events.onStart(async (ctx) => {
    try {
      var req = ctx.task && ctx.task.meta && ctx.task.meta.req;
      if (!req || !req.url) return;
      var fresh = '', kind = '';

      if (/cdn\d*\.(?:telesco\.pe|telegram-cdn\.org)/i.test(req.url)) {
        var src = gopeed.storage.get(SRC_PREFIX + stripToken(req.url));
        if (!src) return;
        var link = parseLink(src);
        if (!link || link.privateChat) return;
        var files = await resolveWeb(link);
        var target = stripToken(req.url);
        for (var i = 0; i < files.length; i++) {
          if (stripToken(files[i].req.url) === target) { fresh = files[i].req.url; break; }
        }
        if (!fresh || fresh === req.url) return;
        kind = 'CDN';
      } else {
        var bf = parseBotFileUrl(req.url);
        if (!token()) return;
        var fileId = '';
        if (bf) fileId = gopeed.storage.get(BOT_PREFIX + bf.filePath);
        if (!fileId) fileId = gopeed.storage.get(BOT_URL_PREFIX + req.url);
        if (!fileId) return;
        var f = await botCall('getFile', { file_id: fileId });
        if (!f || !f.file_path) return;
        if (bf) {
          if (f.file_path !== bf.filePath) rememberBotSource(f.file_path, fileId);
          fresh = botBase() + '/file/bot' + token() + '/' + f.file_path;
        } else {
          fresh = botFileUrl(f.file_path);
          if (fresh !== req.url) rememberBotUrl(fresh, fileId);
        }
        kind = 'Bot 文件';
        if (fresh === req.url) {
          log('info', 'Bot 文件直链已续期');
          return;
        }
      }

      if (typeof req.setUrl === 'function') req.setUrl(fresh);
      else req.url = fresh;
      log('info', '已刷新' + (kind === 'CDN' ? '即将过期的 CDN 直链' : ' Bot 文件直链'));
    } catch (e) {
      log('warn', '直链刷新失败（可删除任务后重新创建）：' + maskSecret(e.message));
    }
  });
})();