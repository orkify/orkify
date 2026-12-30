"use strict";(()=>{var nt="https://orkify.com",at=["cdn.jsdelivr.net","jsdelivr.net","unpkg.com","cdnjs.cloudflare.com","esm.sh","esm.run","skypack.dev","statically.io","jspm.io"];function Oe(l){if(!l)return null;try{let h=new URL(l);return h.protocol!=="https:"&&h.protocol!=="http:"?null:h.origin}catch{return null}}function st(l){let h=new URL(l).hostname.toLowerCase();return at.some(a=>h===a||h.endsWith(`.${a}`))}function Re(l,h){let a=Oe(h);if(a)return a;let A=Oe(l);return A&&!st(A)?A:nt}var Fe=new Set(["127.0.0.1","[::1]","localhost"]);function q(l,h=location.hostname){if(typeof l!="string")return null;let a;try{a=new URL(l)}catch{return null}return a.protocol==="https:"||a.protocol==="blob:"||a.protocol==="http:"&&Fe.has(a.hostname)&&Fe.has(h)?a.href:null}var lt="#6366f1";function Be(l){let h=typeof l=="string"?l.trim():"";return/^(?:#[\da-f]{3,8}|[a-z]{3,30}|(?:rgb|hsl)a?\([\d\s.,%/]{5,60}\))$/i.test(h)?h:lt}var ct=/^data:image\/(?:png|jpeg|gif|webp);base64,[\w+/=]+$/,dt="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";function De(l){let h=JSON.parse(l);delete h.segments;for(let a of h.fonts?.list??[])delete a.fPath,a.fFamily=String(a.fFamily).replace(/[^\w -]/g,"");for(let a of h.assets??[])Array.isArray(a.layers)||(a.e=1,a.u="",ct.test(String(a.p))||(a.p=dt));return h}function Pe(l){return`
    :host {
      all: initial;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      font-size: 14px;
      line-height: 1.5;
      color: hsl(224 71% 4%);
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }

    /* \u2500\u2500 Launcher \u2500\u2500 */
    .orkify-launcher {
      position: fixed;
      bottom: 20px;
      right: 20px;
      width: 56px;
      height: 56px;
      border-radius: 9999px;
      background: ${l};
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 20px 40px -10px rgba(0,0,0,0.3), 0 8px 16px -6px rgba(0,0,0,0.2), 0 2px 4px -1px rgba(0,0,0,0.1);
      transition: transform 0.15s cubic-bezier(0.4,0,0.2,1),
                  box-shadow 0.15s cubic-bezier(0.4,0,0.2,1);
      z-index: 2147483646;
    }

    .orkify-launcher:hover {
      transform: scale(1.05);
      box-shadow: 0 25px 50px -12px rgba(0,0,0,0.35), 0 12px 24px -8px rgba(0,0,0,0.25), 0 4px 8px -2px rgba(0,0,0,0.15);
    }

    .orkify-launcher:active { transform: scale(0.95); }

    .orkify-launcher svg {
      width: 24px;
      height: 24px;
      fill: white;
      transition: transform 0.2s cubic-bezier(0.4,0,0.2,1), opacity 0.15s;
    }

    .orkify-launcher .orkify-icon-close {
      position: absolute;
      opacity: 0;
      transform: rotate(-90deg) scale(0.5);
    }

    .orkify-launcher.open .orkify-icon-chat {
      opacity: 0;
      transform: rotate(90deg) scale(0.5);
    }

    .orkify-launcher.open .orkify-icon-close {
      opacity: 1;
      transform: rotate(0deg) scale(1);
    }

    .orkify-unread {
      display: none;
      position: absolute;
      top: 2px;
      right: 2px;
      width: 12px;
      height: 12px;
      background: hsl(0 72% 51%);
      border-radius: 9999px;
      pointer-events: none;
    }

    .orkify-has-unread .orkify-unread { display: block; }
    .orkify-has-unread.open .orkify-unread { display: none; }

    /* \u2500\u2500 Panel \u2500\u2500 */
    .orkify-panel {
      position: fixed;
      bottom: 88px;
      right: 20px;
      width: 380px;
      max-height: 700px;
      background: hsl(0 0% 100%);
      border-radius: 16px;
      box-shadow: 0 40px 80px -20px rgba(0,0,0,0.35), 0 20px 40px -12px rgba(0,0,0,0.25), 0 6px 12px -3px rgba(0,0,0,0.15), 0 0 0 1px rgba(0,0,0,0.07);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      z-index: 2147483647;
      opacity: 0;
      transform: translateY(12px) scale(0.97);
      pointer-events: none;
      transition: opacity 0.2s cubic-bezier(0.4,0,0.2,1),
                  transform 0.2s cubic-bezier(0.4,0,0.2,1);
    }

    .orkify-panel.open {
      opacity: 1;
      transform: translateY(0) scale(1);
      pointer-events: auto;
    }

    .orkify-panel.orkify-maximized {
      height: calc(100vh - 108px);
      max-height: none;
    }

    .orkify-panel.orkify-maximized .orkify-messages {
      max-height: none;
    }

    /* \u2500\u2500 Header \u2500\u2500 */
    .orkify-header {
      background: ${l};
      color: white;
      padding: 16px 20px;
      position: relative;
      z-index: 1;
    }

    .orkify-header::after {
      content: '';
      position: absolute;
      top: 100%;
      left: 0;
      right: 0;
      height: 14px;
      background: linear-gradient(to bottom, rgba(0,0,0,0.18), transparent);
      pointer-events: none;
    }

    .orkify-header-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 2px;
    }

    .orkify-header h3 {
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }

    .orkify-header p {
      font-size: 12px;
      opacity: 0.75;
      margin-top: 1px;
    }

    .orkify-presence {
      display: flex;
      align-items: center;
      gap: 10px;
      flex: 1;
      min-width: 0;
    }

    .orkify-presence-avatar-wrap {
      position: relative;
      flex-shrink: 0;
    }

    .orkify-presence-avatar {
      width: 56px;
      height: 56px;
      border-radius: 9999px;
      border: 3px solid white;
      object-fit: cover;
      display: block;
    }

    .orkify-presence-dot {
      width: 12px;
      height: 12px;
      border-radius: 9999px;
      background: #9ca3af;
      position: absolute;
      right: 3px;
      bottom: 3px;
      z-index: 1;
      box-shadow: 0 0 0 2.5px white;
    }

    .orkify-presence-dot.online { background: #22c55e; }
    .orkify-presence-dot.recent { background: #facc15; }

    .orkify-presence-info {
      display: flex;
      flex-direction: column;
      gap: 1px;
      min-width: 0;
    }

    .orkify-presence-name {
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .orkify-presence-status {
      font-size: 12px;
      opacity: 0.75;
    }

    .orkify-header-actions {
      display: flex;
      gap: 4px;
      flex-shrink: 0;
      margin-left: auto;
    }

    .orkify-close {
      background: rgba(255,255,255,0.12);
      border: none;
      color: white;
      cursor: pointer;
      padding: 5px;
      border-radius: 9999px;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s;
      flex-shrink: 0;
    }

    .orkify-close:hover { background: rgba(255,255,255,0.2); }

    /* \u2500\u2500 Messages \u2500\u2500 */
    .orkify-messages {
      flex: 1;
      overflow-y: auto;
      padding: 16px;
      min-height: 260px;
      max-height: 360px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      background: hsl(220 14% 96%);
      position: relative;
    }

    .orkify-messages::-webkit-scrollbar { width: 4px; }
    .orkify-messages::-webkit-scrollbar-track { background: transparent; }
    .orkify-messages::-webkit-scrollbar-thumb {
      background: hsl(220 13% 82%);
      border-radius: 2px;
    }

    /* \u2500\u2500 Greeting / empty state \u2500\u2500 */
    .orkify-greeting {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 36px 20px;
      flex: 1;
    }

    .orkify-greeting-icon {
      width: 44px;
      height: 44px;
      border-radius: 9999px;
      background: ${l};
      display: flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 14px;
      opacity: 0.9;
    }

    .orkify-greeting-icon svg {
      width: 22px;
      height: 22px;
      fill: white;
    }

    .orkify-greeting-text {
      color: hsl(220 9% 46%);
      font-size: 13px;
      line-height: 1.5;
      max-width: 240px;
    }

    /* \u2500\u2500 Message bubbles \u2500\u2500 */
    .orkify-msg {
      max-width: 82%;
      padding: 10px 14px;
      border-radius: 12px;
      font-size: 14px;
      line-height: 1.45;
      word-wrap: break-word;
      animation: orkify-fadein 0.2s ease;
    }

    @keyframes orkify-fadein {
      from { opacity: 0; transform: translateY(4px); }
      to { opacity: 1; transform: translateY(0); }
    }

    .orkify-msg-visitor {
      align-self: flex-end;
      background: ${l};
      color: white;
      border-bottom-right-radius: 4px;
    }

    .orkify-msg-visitor .orkify-msg-time {
      color: rgba(255,255,255,0.65);
    }

    .orkify-msg-support {
      align-self: flex-start;
      display: flex;
      align-items: flex-start;
      gap: 8px;
      background: none;
      padding: 0;
      box-shadow: none;
    }

    .orkify-msg-support .orkify-msg-bubble {
      background: hsl(0 0% 100%);
      color: hsl(224 71% 4%);
      border-radius: 12px;
      border-bottom-left-radius: 4px;
      padding: 10px 14px;
      box-shadow: 0 1px 2px 0 rgba(0,0,0,0.05);
      min-width: 0;
    }

    .orkify-msg-link {
      color: inherit;
      text-decoration: underline;
      text-underline-offset: 2px;
      word-break: break-all;
    }

    .orkify-msg-link:hover { opacity: 0.8; }

    .orkify-msg-visitor .orkify-msg-link { color: white; }

    .orkify-img-wrap {
      position: relative;
      display: inline-block;
      margin-top: 4px;
    }

    .orkify-img-wrap:hover .orkify-img-actions { opacity: 1; }

    .orkify-img-actions {
      position: absolute;
      top: 6px;
      right: 6px;
      display: flex;
      gap: 4px;
      opacity: 0;
      transition: opacity 0.15s;
    }

    .orkify-img-btn {
      width: 28px;
      height: 28px;
      border-radius: 9999px;
      background: rgba(0,0,0,0.55);
      color: white;
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      text-decoration: none;
      transition: background 0.15s;
    }

    .orkify-img-btn:hover { background: rgba(0,0,0,0.75); }

    .orkify-img-btn svg {
      width: 14px;
      height: 14px;
    }

    /* \u2500\u2500 Lightbox \u2500\u2500 */
    .orkify-lightbox {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(0,0,0,0.8);
      z-index: 2147483647;
      align-items: center;
      justify-content: center;
      padding: 24px;
      cursor: zoom-out;
    }

    .orkify-lightbox.open { display: flex; }

    .orkify-lightbox-content {
      position: relative;
      max-width: 90vw;
      max-height: 90vh;
    }

    .orkify-lightbox-img {
      max-width: 90vw;
      max-height: 90vh;
      border-radius: 8px;
      object-fit: contain;
      cursor: default;
      display: block;
      box-shadow: 0 20px 60px rgba(0,0,0,0.5);
    }

    .orkify-lightbox-close {
      position: absolute;
      top: -12px;
      right: -12px;
      width: 32px;
      height: 32px;
      border-radius: 9999px;
      background: rgba(0,0,0,0.6);
      color: white;
      border: 1px solid rgba(255,255,255,0.3);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s;
    }

    .orkify-lightbox-close:hover { background: rgba(0,0,0,0.8); }

    .orkify-msg-image {
      max-width: 100%;
      max-height: 200px;
      border-radius: 8px;
      display: block;
      object-fit: contain;
    }

    .orkify-msg-avatar {
      width: 32px;
      height: 32px;
      border-radius: 50%;
      flex-shrink: 0;
      align-self: flex-end;
    }

    .orkify-msg-author {
      font-size: 11px;
      font-weight: 600;
      color: hsl(220 9% 46%);
      margin-bottom: 2px;
    }

    .orkify-msg-time {
      font-size: 11px;
      color: hsl(220 9% 46%);
      margin-top: 3px;
    }

    /* \u2500\u2500 Input area \u2500\u2500 */
    .orkify-input-area {
      padding: 12px 16px;
      display: flex;
      flex-direction: column;
      gap: 0;
      background: hsl(0 0% 100%);
      position: relative;
    }

    .orkify-input-area::before {
      content: '';
      position: absolute;
      bottom: 100%;
      left: 0;
      right: 0;
      height: 14px;
      background: linear-gradient(to top, rgba(0,0,0,0.12), transparent);
      pointer-events: none;
      z-index: 1;
    }

    .orkify-input-row {
      display: flex;
      flex-direction: column;
      border: 1px solid hsl(220 13% 91%);
      border-radius: 12px;
      background: hsl(0 0% 100%);
      transition: border-color 0.15s, box-shadow 0.15s;
    }

    .orkify-input-row:focus-within {
      border-color: transparent;
      box-shadow: 0 0 0 2px ${l}80;
    }

    .orkify-input-actions {
      display: flex;
      align-items: center;
      gap: 2px;
      padding: 4px 6px;
    }

    .orkify-input-actions .orkify-send { margin-left: auto; }

    /* \u2500\u2500 Emoji picker \u2500\u2500 */
    .orkify-emoji-popup {
      display: none;
      flex-direction: column;
      position: absolute;
      bottom: 100%;
      left: 0;
      right: 0;
      margin-bottom: 0;
      background: hsl(0 0% 100%);
      border: 1px solid hsl(220 13% 91%);
      border-radius: 12px 12px 0 0;
      border-bottom: none;
      box-shadow: 0 -4px 12px -2px rgba(0,0,0,0.08);
      overflow: hidden;
      z-index: 1;
    }

    .orkify-emoji-popup.open { display: flex; }

    .orkify-emoji-tabs {
      display: flex;
      border-bottom: 1px solid hsl(220 13% 91%);
      padding: 0 4px;
    }

    .orkify-emoji-tab {
      flex: 1;
      background: none;
      border: none;
      cursor: pointer;
      font-size: 16px;
      padding: 8px 0;
      border-bottom: 2px solid transparent;
      transition: border-color 0.15s, background 0.1s;
      border-radius: 0;
      opacity: 0.5;
    }

    .orkify-emoji-tab:hover { opacity: 0.8; }

    .orkify-emoji-tab.active {
      opacity: 1;
      border-bottom-color: ${l};
    }

    .orkify-emoji-grid {
      display: grid;
      grid-template-columns: repeat(8, 1fr);
      gap: 2px;
      padding: 8px;
      max-height: 180px;
      overflow-y: auto;
    }

    .orkify-emoji-grid::-webkit-scrollbar { width: 4px; }
    .orkify-emoji-grid::-webkit-scrollbar-track { background: transparent; }
    .orkify-emoji-grid::-webkit-scrollbar-thumb {
      background: hsl(220 13% 82%);
      border-radius: 2px;
    }

    .orkify-emoji-btn {
      background: none;
      border: none;
      cursor: pointer;
      font-size: 20px;
      line-height: 1;
      padding: 5px;
      border-radius: 6px;
      transition: background 0.1s, transform 0.1s;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .orkify-emoji-btn:hover {
      background: hsl(220 14% 93%);
      transform: scale(1.15);
    }

    .orkify-attach-toggle {
      width: 36px;
      height: 36px;
      border-radius: 8px;
      background: none;
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      color: hsl(220 9% 46%);
      transition: color 0.15s, background 0.15s;
    }

    .orkify-attach-toggle:hover {
      color: hsl(220 9% 30%);
      background: hsl(220 14% 96%);
    }

    .orkify-attach-toggle svg {
      width: 20px;
      height: 20px;
    }

    /* \u2500\u2500 File preview bar \u2500\u2500 */
    .orkify-file-preview {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 10px;
      margin-bottom: 8px;
      background: hsl(220 14% 96%);
      border: 1px solid hsl(220 13% 91%);
      border-radius: 8px;
      font-size: 12px;
      color: hsl(224 71% 4%);
    }

    .orkify-file-preview-thumb {
      width: 36px;
      height: 36px;
      border-radius: 6px;
      object-fit: cover;
      flex-shrink: 0;
    }

    .orkify-file-preview-icon {
      width: 36px;
      height: 36px;
      border-radius: 6px;
      background: hsl(220 13% 86%);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      font-size: 16px;
    }

    .orkify-file-preview-info {
      flex: 1;
      min-width: 0;
    }

    .orkify-file-preview-name {
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .orkify-file-preview-size {
      color: hsl(220 9% 46%);
      font-size: 11px;
    }

    .orkify-file-preview-remove {
      width: 24px;
      height: 24px;
      border-radius: 6px;
      background: none;
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      color: hsl(220 9% 46%);
      transition: color 0.15s, background 0.15s;
    }

    .orkify-file-preview-remove:hover {
      color: hsl(0 72% 51%);
      background: hsl(0 72% 96%);
    }

    .orkify-file-preview-remove svg {
      width: 14px;
      height: 14px;
    }

    /* \u2500\u2500 File card (in messages) \u2500\u2500 */
    .orkify-file-card {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      margin-top: 4px;
      background: rgba(0,0,0,0.06);
      border-radius: 8px;
      text-decoration: none;
      color: inherit;
      font-size: 12px;
      transition: background 0.15s;
    }

    .orkify-file-card:hover { background: rgba(0,0,0,0.1); }

    .orkify-file-card-icon {
      font-size: 18px;
      flex-shrink: 0;
      line-height: 1;
    }

    .orkify-file-card-info {
      flex: 1;
      min-width: 0;
    }

    .orkify-file-card-name {
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .orkify-file-card-size {
      opacity: 0.7;
      font-size: 11px;
    }

    .orkify-msg-visitor .orkify-file-card {
      background: rgba(255,255,255,0.15);
    }

    .orkify-msg-visitor .orkify-file-card:hover { background: rgba(255,255,255,0.25); }

    /* \u2500\u2500 Drag overlay \u2500\u2500 */
    .orkify-dragover::after {
      content: 'Drop file to attach';
      position: absolute;
      inset: 0;
      background: ${l}18;
      border: 2px dashed ${l};
      border-radius: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 14px;
      font-weight: 500;
      color: ${l};
      z-index: 10;
      pointer-events: none;
    }

    .orkify-emoji-toggle,
    .orkify-gif-toggle {
      width: 36px;
      height: 36px;
      border-radius: 8px;
      background: none;
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      color: hsl(220 9% 46%);
      transition: color 0.15s, background 0.15s;
    }

    .orkify-emoji-toggle:hover,
    .orkify-gif-toggle:hover {
      color: hsl(220 9% 30%);
      background: hsl(220 14% 96%);
    }

    .orkify-emoji-toggle svg,
    .orkify-gif-toggle svg {
      width: 20px;
      height: 20px;
    }

    /* \u2500\u2500 GIF picker \u2500\u2500 */
    .orkify-gif-popup {
      display: none;
      flex-direction: column;
      position: absolute;
      bottom: 100%;
      left: 0;
      right: 0;
      margin-bottom: 0;
      background: hsl(0 0% 100%);
      border: 1px solid hsl(220 13% 91%);
      border-radius: 12px 12px 0 0;
      border-bottom: none;
      box-shadow: 0 -4px 12px -2px rgba(0,0,0,0.08);
      overflow: hidden;
      z-index: 1;
    }

    .orkify-gif-popup.open { display: flex; }

    .orkify-gif-search {
      border: none;
      border-bottom: 1px solid hsl(220 13% 91%);
      padding: 10px 12px;
      font-size: 13px;
      font-family: inherit;
      outline: none;
      background: transparent;
      color: hsl(224 71% 4%);
    }

    .orkify-gif-search::placeholder { color: hsl(220 9% 46%); opacity: 1; }

    .orkify-gif-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 4px;
      padding: 6px;
      max-height: 220px;
      overflow-y: auto;
    }

    .orkify-gif-grid::-webkit-scrollbar { width: 4px; }
    .orkify-gif-grid::-webkit-scrollbar-track { background: transparent; }
    .orkify-gif-grid::-webkit-scrollbar-thumb {
      background: hsl(220 13% 82%);
      border-radius: 2px;
    }

    .orkify-gif-item {
      width: 100%;
      height: 100px;
      object-fit: cover;
      border-radius: 6px;
      cursor: pointer;
      transition: opacity 0.1s, transform 0.1s;
    }

    .orkify-gif-item:hover {
      opacity: 0.85;
      transform: scale(1.02);
    }

    .orkify-gif-empty {
      grid-column: 1 / -1;
      text-align: center;
      padding: 24px 12px;
      font-size: 13px;
      color: hsl(220 9% 46%);
    }

    .orkify-gif-attrib {
      text-align: center;
      padding: 4px;
      font-size: 10px;
      color: hsl(220 9% 64%);
      border-top: 1px solid hsl(220 13% 91%);
    }

    .orkify-input {
      width: 100%;
      border: none;
      border-radius: 12px 12px 0 0;
      padding: 12px 14px 8px;
      font-size: 14px;
      font-family: inherit;
      resize: none;
      max-height: 100px;
      min-height: 44px;
      outline: none;
      overflow: hidden;
      background: transparent;
      color: hsl(224 71% 4%);
      line-height: 1.4;
    }

    .orkify-input::placeholder { color: hsl(220 9% 46%); opacity: 1; }

    .orkify-send {
      width: 32px;
      height: 32px;
      border-radius: 9999px;
      background: ${l};
      color: white;
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      transition: opacity 0.15s, transform 0.15s;
    }

    .orkify-send:hover { opacity: 0.9; transform: scale(1.05); }
    .orkify-send:active { transform: scale(0.95); }
    .orkify-send:disabled { opacity: 0.4; cursor: not-allowed; transform: none; }

    .orkify-send svg {
      width: 16px;
      height: 16px;
      fill: white;
    }

    /* \u2500\u2500 Form \u2500\u2500 */
    .orkify-form {
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      background: hsl(0 0% 100%);
      border-top: 1px solid hsl(220 13% 91%);
    }

    .orkify-form-title {
      font-size: 14px;
      font-weight: 600;
      color: hsl(224 71% 4%);
    }

    .orkify-form-group {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .orkify-form label {
      font-size: 12px;
      font-weight: 500;
      color: hsl(220 9% 46%);
    }

    .orkify-form input {
      width: 100%;
      border: 1px solid hsl(220 13% 91%);
      border-radius: 8px;
      padding: 8px 12px;
      font-size: 14px;
      font-family: inherit;
      outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
      background: hsl(220 14% 96%);
      color: hsl(224 71% 4%);
    }

    .orkify-form input:focus {
      border-color: transparent;
      box-shadow: 0 0 0 2px ${l}80;
      background: hsl(0 0% 100%);
    }

    .orkify-form input::placeholder { color: hsl(220 9% 46%); opacity: 1; }

    .orkify-form-submit {
      background: ${l};
      color: white;
      border: none;
      border-radius: 8px;
      padding: 10px;
      cursor: pointer;
      font-size: 14px;
      font-weight: 500;
      font-family: inherit;
      transition: opacity 0.15s;
      margin-top: 2px;
    }

    .orkify-form-submit:hover { opacity: 0.9; }

    /* \u2500\u2500 Powered by \u2500\u2500 */
    .orkify-powered {
      text-align: center;
      padding: 8px 16px;
      font-size: 11px;
      color: hsl(220 9% 46%);
      background: hsl(0 0% 100%);
      border-top: 1px solid hsl(220 14% 96%);
    }

    .orkify-powered a {
      color: hsl(220 9% 36%);
      text-decoration: none;
      font-weight: 500;
    }

    .orkify-powered a:hover { text-decoration: underline; }

    /* \u2500\u2500 Mobile \u2500\u2500 */
    @media (max-width: 480px) {
      .orkify-panel {
        width: calc(100vw - 16px);
        right: 8px;
        bottom: 84px;
        max-height: calc(100vh - 104px);
      }
      .orkify-launcher {
        bottom: 16px;
        right: 16px;
      }
    }

    /* \u2500\u2500 Loading indicator \u2500\u2500 */
    .orkify-loading {
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 6px;
      padding: 32px 0;
    }
    .orkify-loading-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: hsl(215 14% 60%);
      animation: orkify-bounce 1.2s infinite ease-in-out;
    }
    .orkify-loading-dot:nth-child(2) { animation-delay: 0.15s; }
    .orkify-loading-dot:nth-child(3) { animation-delay: 0.3s; }
    @keyframes orkify-bounce {
      0%, 80%, 100% { opacity: 0.3; transform: scale(0.8); }
      40% { opacity: 1; transform: scale(1); }
    }

    /* \u2500\u2500 Failed message error state \u2500\u2500 */
    .orkify-msg-failed .orkify-msg-visitor,
    .orkify-msg-failed .orkify-msg-bubble {
      opacity: 0.7;
    }
    .orkify-msg-error {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 4px;
      font-size: 0.7rem;
      color: hsl(0 72% 51%);
      padding: 2px 4px 0;
      animation: orkify-fadein 0.15s ease;
    }
    .orkify-msg-error button {
      background: none;
      border: none;
      color: inherit;
      font: inherit;
      text-decoration: underline;
      cursor: pointer;
      padding: 0;
    }

    /* \u2500\u2500 Dark mode \u2014 matches Orkify design system \u2500\u2500 */
    :host(.orkify-dark) { color: hsl(210 20% 98%); }

    /* Primary-foreground: inherit from host page's design system */
    :host(.orkify-dark) .orkify-header { color: var(--color-primary-foreground, hsl(224 71% 4%)); }
    :host(.orkify-dark) .orkify-close { color: var(--color-primary-foreground, hsl(224 71% 4%)); }
    :host(.orkify-dark) .orkify-close:hover { background: rgba(0,0,0,0.1); }
    :host(.orkify-dark) .orkify-msg-visitor { color: var(--color-primary-foreground, hsl(224 71% 4%)); }
    :host(.orkify-dark) .orkify-msg-visitor .orkify-msg-time { color: color-mix(in srgb, var(--color-primary-foreground, hsl(224 71% 4%)) 55%, transparent); }
    :host(.orkify-dark) .orkify-send svg { fill: var(--color-primary-foreground, hsl(224 71% 4%)); }
    :host(.orkify-dark) .orkify-form-submit { color: var(--color-primary-foreground, hsl(224 71% 4%)); }
    :host(.orkify-dark) .orkify-launcher svg { fill: var(--color-primary-foreground, hsl(224 71% 4%)); }

    :host(.orkify-dark) .orkify-panel {
      background: hsl(224 71% 6%);
      box-shadow: 0 40px 80px -20px rgba(0,0,0,0.7), 0 20px 40px -12px rgba(0,0,0,0.5), 0 6px 12px -3px rgba(0,0,0,0.3), 0 0 0 1px rgba(255,255,255,0.07);
    }

    :host(.orkify-dark) .orkify-messages { background: hsl(224 71% 4%); }

    :host(.orkify-dark) .orkify-header::after {
      background: linear-gradient(to bottom, rgba(0,0,0,0.35), transparent);
    }

    :host(.orkify-dark) .orkify-input-area::before {
      background: linear-gradient(to top, rgba(0,0,0,0.3), transparent);
    }

    :host(.orkify-dark) .orkify-msg-support .orkify-msg-bubble {
      background: hsl(215 28% 17%);
      color: hsl(210 20% 98%);
      box-shadow: none;
    }

    :host(.orkify-dark) .orkify-msg-support .orkify-msg-bubble .orkify-msg-time { color: hsl(217 10% 64%); }
    :host(.orkify-dark) .orkify-msg-author { color: hsl(217 10% 64%); }

    :host(.orkify-dark) .orkify-input-area {
      background: hsl(224 71% 6%);
    }

    :host(.orkify-dark) .orkify-input-row {
      border-color: hsl(215 28% 17%);
      background: hsl(224 71% 4%);
    }

    :host(.orkify-dark) .orkify-input-row:focus-within {
      border-color: transparent;
    }

    :host(.orkify-dark) .orkify-emoji-popup {
      background: hsl(224 71% 6%);
      border-color: hsl(215 28% 17%);
      box-shadow: 0 4px 6px -1px rgba(0,0,0,0.3), 0 2px 4px -2px rgba(0,0,0,0.2);
    }

    :host(.orkify-dark) .orkify-emoji-tabs { border-bottom-color: hsl(215 28% 17%); }
    :host(.orkify-dark) .orkify-emoji-grid::-webkit-scrollbar-thumb { background: hsl(215 28% 17%); }
    :host(.orkify-dark) .orkify-emoji-btn:hover { background: hsl(215 28% 17%); }

    :host(.orkify-dark) .orkify-attach-toggle { color: hsl(217 10% 64%); }
    :host(.orkify-dark) .orkify-attach-toggle:hover {
      color: hsl(210 20% 98%);
      background: hsl(215 28% 17%);
    }

    :host(.orkify-dark) .orkify-file-preview {
      background: hsl(224 71% 4%);
      border-color: hsl(215 28% 17%);
      color: hsl(210 20% 98%);
    }

    :host(.orkify-dark) .orkify-file-preview-icon { background: hsl(215 28% 17%); }
    :host(.orkify-dark) .orkify-file-preview-size { color: hsl(217 10% 64%); }
    :host(.orkify-dark) .orkify-file-preview-remove { color: hsl(217 10% 64%); }
    :host(.orkify-dark) .orkify-file-preview-remove:hover {
      color: hsl(0 72% 60%);
      background: hsl(0 72% 15%);
    }

    :host(.orkify-dark) .orkify-file-card { background: rgba(255,255,255,0.08); }
    :host(.orkify-dark) .orkify-file-card:hover { background: rgba(255,255,255,0.12); }
    :host(.orkify-dark) .orkify-msg-visitor .orkify-file-card { background: rgba(0,0,0,0.15); }
    :host(.orkify-dark) .orkify-msg-visitor .orkify-file-card:hover { background: rgba(0,0,0,0.25); }

    :host(.orkify-dark) .orkify-emoji-toggle,
    :host(.orkify-dark) .orkify-gif-toggle { color: hsl(217 10% 64%); }
    :host(.orkify-dark) .orkify-emoji-toggle:hover,
    :host(.orkify-dark) .orkify-gif-toggle:hover {
      color: hsl(210 20% 98%);
      background: hsl(215 28% 17%);
    }

    :host(.orkify-dark) .orkify-gif-popup {
      background: hsl(224 71% 6%);
      border-color: hsl(215 28% 17%);
      box-shadow: 0 4px 6px -1px rgba(0,0,0,0.3), 0 2px 4px -2px rgba(0,0,0,0.2);
    }

    :host(.orkify-dark) .orkify-gif-search {
      border-bottom-color: hsl(215 28% 17%);
      color: hsl(210 20% 98%);
    }

    :host(.orkify-dark) .orkify-gif-search::placeholder { color: hsl(217 10% 64%); }
    :host(.orkify-dark) .orkify-gif-grid::-webkit-scrollbar-thumb { background: hsl(215 28% 17%); }
    :host(.orkify-dark) .orkify-gif-empty { color: hsl(217 10% 64%); }
    :host(.orkify-dark) .orkify-gif-attrib {
      color: hsl(217 10% 50%);
      border-top-color: hsl(215 28% 17%);
    }

    :host(.orkify-dark) .orkify-input {
      color: hsl(210 20% 98%);
    }

    :host(.orkify-dark) .orkify-input::placeholder { color: hsl(217 10% 64%); }

    :host(.orkify-dark) .orkify-messages::-webkit-scrollbar-thumb { background: hsl(215 28% 17%); }

    :host(.orkify-dark) .orkify-greeting-text { color: hsl(217 10% 64%); }

    :host(.orkify-dark) .orkify-form {
      background: hsl(224 71% 6%);
      border-top-color: hsl(215 28% 17%);
    }

    :host(.orkify-dark) .orkify-form-title { color: hsl(210 20% 98%); }
    :host(.orkify-dark) .orkify-form label { color: hsl(217 10% 64%); }

    :host(.orkify-dark) .orkify-form input {
      background: hsl(224 71% 4%);
      border-color: hsl(215 28% 17%);
      color: hsl(210 20% 98%);
    }

    :host(.orkify-dark) .orkify-form input:focus {
      background: hsl(224 71% 6%);
      border-color: transparent;
    }

    :host(.orkify-dark) .orkify-powered {
      background: hsl(224 71% 6%);
      border-top-color: hsl(215 28% 17%);
    }

    :host(.orkify-dark) .orkify-powered a { color: hsl(217 10% 64%); }

    :host(.orkify-dark) .orkify-msg-error { color: hsl(0 62% 68%); }

    :host(.orkify-dark) .orkify-launcher {
      box-shadow: 0 20px 40px -10px rgba(0,0,0,0.5), 0 8px 16px -6px rgba(0,0,0,0.4), 0 2px 4px -1px rgba(0,0,0,0.25);
    }

    :host(.orkify-dark) .orkify-launcher:hover {
      box-shadow: 0 25px 50px -12px rgba(0,0,0,0.6), 0 12px 24px -8px rgba(0,0,0,0.45), 0 4px 8px -2px rgba(0,0,0,0.3);
    }
  `}var Ue="orkify_chat_",pt='<svg class="orkify-icon-chat" viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h14l4 4V4c0-1.1-.9-2-2-2zm0 15.17L18.83 16H4V4h16v13.17z"/></svg>',ft='<svg class="orkify-icon-close" viewBox="0 0 24 24"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',mt='<svg viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>',ht='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>',gt='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="3"/><text x="12" y="15" text-anchor="middle" font-size="8" font-weight="700" fill="currentColor" stroke="none">GIF</text></svg>',ut='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>',yt=8*1024*1024,Ge=new Set(["image/png","image/jpeg","image/gif","image/webp","image/svg+xml","application/pdf","text/plain","text/csv","application/zip"]),kt="https://cdnjs.cloudflare.com/ajax/libs/lottie-web/5.12.2/lottie_light.min.js",xt="sha512-Pe5arL9TnWlLgXT1VY0d50tfo6J9bh0qM7irYJuACQcGz7mbIahBXZmNeav+46mTQBtPY170Vi89KDa4kd4QVg==",ke=null;function bt(){return ke||(ke=new Promise((l,h)=>{let a=window,A=a.lottie,M=document.createElement("script");M.src=kt,M.integrity=xt,M.crossOrigin="anonymous",M.onload=()=>{let Q=a.lottie;A&&(a.lottie=A),Q&&Q!==A?l(Q):h(new Error("lottie-web is not available"))},M.onerror=()=>h(new Error("Failed to load lottie-web")),document.head.appendChild(M)})),ke}function Ke(l){return l===0?"":l<1024?`${l} B`:l<1024*1024?`${(l/1024).toFixed(1)} KB`:`${(l/(1024*1024)).toFixed(1)} MB`}function qe(l){return l.startsWith("image/")?"\u{1F5BC}":l==="application/pdf"?"\u{1F4C4}":l.startsWith("text/")?"\u{1F4DD}":l==="application/zip"?"\u{1F4E6}":"\u{1F4CE}"}var We=[{icon:"\u{1F600}",emojis:["\u{1F600}","\u{1F603}","\u{1F604}","\u{1F601}","\u{1F606}","\u{1F605}","\u{1F923}","\u{1F602}","\u{1F642}","\u{1F60A}","\u{1F607}","\u{1F970}","\u{1F60D}","\u{1F929}","\u{1F618}","\u{1F60B}","\u{1F61B}","\u{1F914}","\u{1F92B}","\u{1F92D}","\u{1F60F}","\u{1F60C}","\u{1F634}","\u{1F92F}","\u{1F60E}","\u{1F978}","\u{1F624}","\u{1F979}","\u{1F622}","\u{1F62D}","\u{1F631}","\u{1F97A}"]},{icon:"\u{1F44B}",emojis:["\u{1F44B}","\u{1F91A}","\u{1F590}\uFE0F","\u270B","\u{1F44C}","\u{1F90C}","\u270C\uFE0F","\u{1F91E}","\u{1F91F}","\u{1F918}","\u{1F919}","\u{1F44D}","\u{1F44E}","\u270A","\u{1F44A}","\u{1F44F}","\u{1F64C}","\u{1FAF6}","\u{1F450}","\u{1F91D}","\u{1F64F}","\u{1F4AA}","\u{1FAE1}","\u{1F448}","\u{1F449}","\u{1F446}","\u{1F447}","\u261D\uFE0F","\u{1F440}","\u{1F9E0}","\u{1F480}","\u{1FAF5}"]},{icon:"\u2764\uFE0F",emojis:["\u2764\uFE0F","\u{1F9E1}","\u{1F49B}","\u{1F49A}","\u{1F499}","\u{1F49C}","\u{1F5A4}","\u{1F90D}","\u{1F90E}","\u{1F494}","\u2764\uFE0F\u200D\u{1F525}","\u2764\uFE0F\u200D\u{1FA79}","\u{1F495}","\u{1F49E}","\u{1F493}","\u{1F497}","\u{1F496}","\u{1F498}","\u{1F49D}","\u{1F49F}","\u{1F48B}","\u{1F48C}","\u{1F490}","\u{1F339}","\u{1F940}","\u{1F338}","\u{1F33A}","\u{1F33B}","\u{1F33C}","\u{1F337}","\u{1F4AE}","\u2665\uFE0F"]},{icon:"\u{1F389}",emojis:["\u{1F389}","\u{1F38A}","\u{1F388}","\u{1F381}","\u{1F380}","\u{1F3C6}","\u{1F947}","\u{1F948}","\u{1F949}","\u26BD","\u{1F3C0}","\u{1F3AE}","\u{1F3AF}","\u{1F3B2}","\u{1F3AD}","\u{1F3A8}","\u{1F3AC}","\u{1F3A4}","\u{1F3A7}","\u{1F3B5}","\u{1F3B6}","\u{1F3B9}","\u{1F3B8}","\u{1F941}","\u{1F3BA}","\u{1F3BB}","\u{1F3AA}","\u{1F39F}\uFE0F","\u{1F3B0}","\u{1F3B3}","\u{1F3C5}","\u{1F397}\uFE0F"]},{icon:"\u{1F680}",emojis:["\u{1F680}","\u2708\uFE0F","\u{1F697}","\u{1F695}","\u{1F3CE}\uFE0F","\u{1F693}","\u{1F691}","\u{1F692}","\u{1F6F8}","\u26F5","\u{1F6A2}","\u23F0","\u{1F514}","\u{1F4F1}","\u{1F4BB}","\u{1F5A5}\uFE0F","\u{1F4F8}","\u{1F4A1}","\u{1F50B}","\u{1F50C}","\u{1F4E6}","\u{1F4DD}","\u{1F4CE}","\u2702\uFE0F","\u{1F4CC}","\u{1F511}","\u{1F512}","\u{1F513}","\u{1F6E0}\uFE0F","\u2699\uFE0F","\u{1F9F2}","\u{1F52D}"]},{icon:"\u2728",emojis:["\u2728","\u2B50","\u{1F31F}","\u{1F4AB}","\u26A1","\u{1F525}","\u{1F4A5}","\u{1F308}","\u2600\uFE0F","\u{1F327}\uFE0F","\u2744\uFE0F","\u{1F4A7}","\u{1F30A}","\u{1F30D}","\u{1F315}","\u{1F319}","\u2705","\u274C","\u2753","\u2757","\u{1F4AF}","\u2B55","\u{1F534}","\u{1F7E2}","\u{1F535}","\u26AA","\u26AB","\u{1F6A9}","\u{1F3F3}\uFE0F","\u{1F3F4}","\u{1F195}","\u{1F197}"]}];(function(){let l=document.currentScript,h=l instanceof HTMLScriptElement?l:null;if(h||(h=document.querySelector("script[data-widget-key]")),!h)return;let a=h.getAttribute("data-widget-key");if(!a)return;let A=h;M();function M(Q=!1){let W=A,xe=window.__orkify_visitor,pe=xe,Ve=W.getAttribute("data-visitor-name")||pe?.name||"",F=W.getAttribute("data-visitor-email")||pe?.email||"",se=W.getAttribute("data-visitor-hash")||pe?.hash||"",le=W.getAttribute("data-klipy-key")||"",z=Re(W.src,W.getAttribute("data-api-base")),v=F?`${Ue}${a}_${F}`:`${Ue}${a}`;xe===null&&!F&&(localStorage.removeItem(`${v}_thread`),localStorage.removeItem(`${v}_name`),localStorage.removeItem(`${v}_email`));let B=null,g=localStorage.getItem(`${v}_thread`),V=Ve||localStorage.getItem(`${v}_name`)||"",ce=F||localStorage.getItem(`${v}_email`)||"",T=null,Z=1e3,Ye=3e4,$=null,U=!1,E=!1,G=null,L=null,_=null,S=null,fe=null,H,x,w,ee=document.createElement("div");ee.id="orkify-chat-widget",document.body.appendChild(ee);let te=ee.attachShadow({mode:"closed"});function me(){let e=document.documentElement.style.colorScheme,t;e?t=e==="dark":document.documentElement.classList.contains("dark")?t=!0:document.documentElement.dataset.theme?t=document.documentElement.dataset.theme==="dark":t=window.matchMedia("(prefers-color-scheme: dark)").matches,ee.classList.toggle("orkify-dark",t)}me();let be=new MutationObserver(me);be.observe(document.documentElement,{attributes:!0,attributeFilter:["class","style","data-theme"]}),window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change",me);let I=null,he=!1;function Je(e){let t=Math.max(0,Math.floor((Date.now()-e)/1e3));return t<60?"Active now":t<3600?`Active ${Math.floor(t/60)}m ago`:t<86400?`Active ${Math.floor(t/3600)}h ago`:`Active ${Math.floor(t/86400)}d ago`}function Xe(e){let t=q(e.avatar);if(!e.isBot||!t)return;let o=new Date(e.timestamp).getTime();_&&o<_.timestamp||(_={name:e.author,avatar:t,timestamp:o},ve())}function ve(){if(!S||!_)return;let e=Date.now()-_.timestamp,t=e<300*1e3,o=e<3600*1e3;S.innerHTML="",S.style.display="flex";let r=S.parentElement;if(r){let u=r.querySelector("h3");u&&(u.style.display="none");let N=r.parentElement?.querySelector(".orkify-subtitle");N&&(N.style.display="none")}let c=document.createElement("div");c.className="orkify-presence-avatar-wrap";let n=document.createElement("img");n.className="orkify-presence-avatar",n.src=_.avatar,n.alt="",c.appendChild(n);let p=document.createElement("span");p.className=`orkify-presence-dot${t?" online":o?" recent":""}`,c.appendChild(p),S.appendChild(c);let i=document.createElement("div");i.className="orkify-presence-info";let f=document.createElement("div");f.className="orkify-presence-name",f.textContent=_.name,i.appendChild(f);let m=document.createElement("div");m.className="orkify-presence-status",m.textContent=Je(_.timestamp),i.appendChild(m),S.appendChild(i)}async function Qe(){try{let e=await fetch(`${z}/api/chat/config?widgetKey=${a}`);if(!e.ok||(B=await e.json(),!B))return;let t=`${v}_thread_lookup`;if(F&&se&&!g&&!sessionStorage.getItem(t)){try{let o=await fetch(`${z}/api/chat/thread?widgetKey=${a}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({widgetKey:a,visitorEmail:F,visitorHash:se})});if(o.ok){let r=await o.json();r.threadId&&(g=r.threadId,localStorage.setItem(`${v}_thread`,r.threadId))}}catch{}sessionStorage.setItem(t,"1")}Ze()}catch(e){console.error("[Orkify Chat] Init failed:",e)}}function we(){he||!g||(he=!0,rt().catch(()=>{he=!1}),K())}function Ze(){if(!B)return;let e=document.createElement("style");e.textContent=Pe(Be(B.color)),te.appendChild(e),H=document.createElement("button"),H.className="orkify-launcher",H.innerHTML=pt+ft+'<span class="orkify-unread"></span>',H.addEventListener("click",Te),te.appendChild(H),x=document.createElement("div"),x.className="orkify-panel";let t=document.createElement("div");t.className="orkify-header";let o=document.createElement("div");o.className="orkify-header-top";let r=document.createElement("h3");r.textContent=B.title;let c=document.createElement("button");c.className="orkify-close",c.title="Maximize";let n='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',p='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';c.innerHTML=n,c.addEventListener("click",()=>{let k=x.classList.toggle("orkify-maximized");c.innerHTML=k?p:n,c.title=k?"Restore":"Maximize"});let i=document.createElement("button");i.className="orkify-close",i.title="Close",i.innerHTML='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>',i.addEventListener("click",Te),S=document.createElement("div"),S.className="orkify-presence",S.style.display="none";let f=document.createElement("div");f.className="orkify-header-actions",f.appendChild(c),f.appendChild(i),o.appendChild(r),o.appendChild(S),o.appendChild(f),t.appendChild(o);let m=document.createElement("p");if(m.className="orkify-subtitle",m.textContent="We typically reply within a few minutes",t.appendChild(m),fe=setInterval(()=>{_&&ve()},3e4),x.appendChild(t),w=document.createElement("div"),w.className="orkify-messages",!g)Le();else{let k=document.createElement("div");k.className="orkify-loading",k.innerHTML='<span class="orkify-loading-dot"></span><span class="orkify-loading-dot"></span><span class="orkify-loading-dot"></span>',w.appendChild(k)}x.appendChild(w),V&&ce?Ce():tt();let u=document.createElement("div");u.className="orkify-powered",u.innerHTML='Powered by <a href="https://orkify.com" target="_blank" rel="noopener">orkify</a>',x.appendChild(u),I=document.createElement("div"),I.className="orkify-lightbox",I.addEventListener("click",k=>{k.target===I&&ge()});let b=document.createElement("div");b.className="orkify-lightbox-content";let N=document.createElement("img");N.className="orkify-lightbox-img",N.alt="",b.appendChild(N);let C=document.createElement("button");C.className="orkify-lightbox-close",C.type="button",C.innerHTML='<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>',C.addEventListener("click",ge),b.appendChild(C),I.appendChild(b),te.appendChild(x),te.appendChild(I),Q&&(U=!0,x.classList.add("open"),H.classList.add("open"),we())}function et(e){let t=q(e);if(!I||!t)return;let o=I.querySelector(".orkify-lightbox-img");o.src=t,I.classList.add("open"),window.addEventListener("keydown",Ee)}function ge(){if(!I)return;I.classList.remove("open");let e=I.querySelector(".orkify-lightbox-img");e.src="",window.removeEventListener("keydown",Ee)}function Ee(e){e.key==="Escape"&&ge()}function Le(){if(!B)return;let e=document.createElement("div");e.className="orkify-greeting";let t=document.createElement("div");t.className="orkify-greeting-icon",t.innerHTML='<svg viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h14l4 4V4c0-1.1-.9-2-2-2z"/></svg>',e.appendChild(t);let o=document.createElement("div");o.className="orkify-greeting-text",o.textContent=B.greeting,e.appendChild(o),w.appendChild(e)}function tt(){if(!B)return;let e=document.createElement("div");e.className="orkify-form";let t=document.createElement("div");t.className="orkify-form-title",t.textContent="Start a conversation",e.appendChild(t);let o=document.createElement("div");o.className="orkify-form-group";let r=document.createElement("label");r.textContent="Name";let c=document.createElement("input");c.type="text",c.placeholder="Your name",o.appendChild(r),o.appendChild(c);let n=document.createElement("div");n.className="orkify-form-group";let p=document.createElement("label");p.textContent="Email";let i=document.createElement("input");i.type="email",i.placeholder="you@example.com",n.appendChild(p),n.appendChild(i);let f=document.createElement("button");f.className="orkify-form-submit",f.textContent="Start chat",f.addEventListener("click",()=>{let m=c.value.trim(),u=i.value.trim();!m||!u||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u)||(V=m,ce=u,localStorage.setItem(`${v}_name`,m),localStorage.setItem(`${v}_email`,u),e.remove(),Ce())}),e.appendChild(o),e.appendChild(n),e.appendChild(f),x.insertBefore(e,x.querySelector(".orkify-powered"))}function Ce(){let e=document.createElement("div");e.className="orkify-input-area";let t=document.createElement("div");t.className="orkify-emoji-popup";let o=document.createElement("div");o.className="orkify-emoji-tabs";let r=document.createElement("div");r.className="orkify-emoji-grid";function c(s){r.innerHTML="";for(let d of We[s].emojis){let y=document.createElement("button");y.className="orkify-emoji-btn",y.textContent=d,y.type="button",y.addEventListener("click",()=>{k.value+=d,k.focus(),k.dispatchEvent(new Event("input")),t.classList.remove("open")}),r.appendChild(y)}o.querySelectorAll(".orkify-emoji-tab").forEach((d,y)=>{d.classList.toggle("active",y===s)})}We.forEach((s,d)=>{let y=document.createElement("button");y.className="orkify-emoji-tab",y.textContent=s.icon,y.type="button",y.addEventListener("click",()=>c(d)),o.appendChild(y)}),t.appendChild(o),t.appendChild(r),c(0);let n=document.createElement("div");n.className="orkify-gif-popup";let p=document.createElement("input");p.className="orkify-gif-search",p.type="text",p.placeholder="Search GIFs...";let i=document.createElement("div");i.className="orkify-gif-grid";let f=document.createElement("div");f.className="orkify-gif-attrib",f.textContent="Powered by Klipy",n.appendChild(p),n.appendChild(i),n.appendChild(f);let m={trending:null,searches:{}},u=null;function b(s){if(i.innerHTML="",s.length===0){let d=document.createElement("div");d.className="orkify-gif-empty",d.textContent="No GIFs found",i.appendChild(d);return}for(let d of s){let y=document.createElement("img");y.className="orkify-gif-item",y.src=d.preview,y.alt="GIF",y.loading="lazy",y.addEventListener("click",()=>{n.classList.remove("open"),je(d.url)}),i.appendChild(y)}}async function N(s){if(!le){i.innerHTML='<div class="orkify-gif-empty">GIF search not configured</div>';return}let d=s||"__trending__";if(d==="__trending__"&&m.trending){b(m.trending);return}if(m.searches[d]){b(m.searches[d]);return}i.innerHTML='<div class="orkify-gif-empty">Loading...</div>';try{let y=s?"search":"trending",J=new URLSearchParams({per_page:"20",page:"1",customer_id:"orkify_widget",content_filter:"medium"});s&&J.set("q",s);let P=await fetch(`https://api.klipy.com/api/v1/${le}/gifs/${y}?${J}`);if(!P.ok)return;let ye=((await P.json())?.data?.data??[]).flatMap($e=>{let X=$e.file,_e=q(X?.hd?.gif?.url??X?.md?.gif?.url),He=q(X?.sm?.gif?.url??X?.xs?.gif?.url);return!_e||!He?[]:{id:String($e.id),url:_e,preview:He,width:X?.sm?.gif?.width??220,height:X?.sm?.gif?.height??220}});s?m.searches[d]=ye:m.trending=ye,b(ye)}catch{i.innerHTML='<div class="orkify-gif-empty">Failed to load GIFs</div>'}}p.addEventListener("input",()=>{u&&clearTimeout(u),u=setTimeout(()=>N(p.value.trim()),300)});let C=document.createElement("div");C.className="orkify-input-row";let k=document.createElement("textarea");k.className="orkify-input",k.placeholder="Write a message...",k.rows=1,k.addEventListener("keydown",s=>{s.key==="Enter"&&!s.shiftKey&&(s.preventDefault(),G?Ae(G):Se(k))}),k.addEventListener("input",()=>{k.style.height="auto",k.style.height=Math.min(k.scrollHeight,80)+"px"});let D=document.createElement("button");D.className="orkify-emoji-toggle",D.innerHTML=ht,D.type="button",D.addEventListener("click",s=>{s.stopPropagation(),n.classList.remove("open"),t.classList.toggle("open")});let O=document.createElement("button");O.className="orkify-gif-toggle",O.innerHTML=gt,O.type="button",O.addEventListener("click",s=>{s.stopPropagation(),t.classList.remove("open");let d=!n.classList.contains("open");n.classList.toggle("open"),d&&N(p.value.trim())}),te.addEventListener("click",s=>{let d=s.target;!t.contains(d)&&d!==D&&t.classList.remove("open"),!n.contains(d)&&d!==O&&n.classList.remove("open")});let j=document.createElement("input");j.type="file",j.style.display="none",j.accept=Array.from(Ge).join(","),j.addEventListener("change",()=>{j.files?.[0]&&Me(j.files[0]),j.value=""});let ne=document.createElement("button");ne.className="orkify-attach-toggle",ne.innerHTML=ut,ne.type="button",ne.addEventListener("click",s=>{s.stopPropagation(),t.classList.remove("open"),n.classList.remove("open"),j.click()});function Me(s){if(!Ge.has(s.type)){alert("File type not supported");return}if(s.size>yt){alert("File too large (max 8 MB)");return}G=s,it(s)}function it(s){if(ze(),L=document.createElement("div"),L.className="orkify-file-preview",s.type.startsWith("image/")){let R=document.createElement("img");R.className="orkify-file-preview-thumb",R.src=URL.createObjectURL(s),R.alt="",L.appendChild(R)}else{let R=document.createElement("div");R.className="orkify-file-preview-icon",R.textContent=qe(s.type),L.appendChild(R)}let d=document.createElement("div");d.className="orkify-file-preview-info";let y=document.createElement("div");y.className="orkify-file-preview-name",y.textContent=s.name,d.appendChild(y);let J=document.createElement("div");J.className="orkify-file-preview-size",J.textContent=Ke(s.size),d.appendChild(J),L.appendChild(d);let P=document.createElement("button");P.className="orkify-file-preview-remove",P.type="button",P.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>',P.addEventListener("click",()=>{G=null,ze()}),L.appendChild(P),e.insertBefore(L,C)}function ze(){if(L){let s=L.querySelector(".orkify-file-preview-thumb");s&&URL.revokeObjectURL(s.src),L.remove(),L=null}}let ae=0;x.addEventListener("dragenter",s=>{s.preventDefault(),ae++,x.classList.add("orkify-dragover")}),x.addEventListener("dragleave",()=>{ae--,ae<=0&&(ae=0,x.classList.remove("orkify-dragover"))}),x.addEventListener("dragover",s=>{s.preventDefault()}),x.addEventListener("drop",s=>{s.preventDefault(),ae=0,x.classList.remove("orkify-dragover");let d=s.dataTransfer?.files[0];d&&Me(d)});let de=document.createElement("button");de.className="orkify-send",de.innerHTML=mt,de.addEventListener("click",()=>{G?Ae(G):Se(k)});let Y=document.createElement("div");Y.className="orkify-input-actions",Y.appendChild(ne),Y.appendChild(D),le&&Y.appendChild(O),Y.appendChild(de),C.appendChild(k),C.appendChild(Y),e.appendChild(j),e.appendChild(t),le&&e.appendChild(n),e.appendChild(C),x.insertBefore(e,x.querySelector(".orkify-powered"))}function ue(){requestAnimationFrame(()=>{requestAnimationFrame(()=>{w.scrollTop=w.scrollHeight})})}function Te(){if((window.__orkify_visitor?.email||"")!==F){T&&T.close(),$&&clearTimeout($),ee.remove(),M(!0);return}U=!U,x.classList.toggle("open",U),H.classList.toggle("open",U),U&&(H.classList.remove("orkify-has-unread"),we(),ue())}function oe(e){Xe(e),!U&&e.isBot&&H.classList.add("orkify-has-unread");let t=w.querySelector(".orkify-greeting");t&&t.remove();let o=document.createElement("div");o.className=`orkify-msg ${e.isBot?"orkify-msg-support":"orkify-msg-visitor"}`;let r=o;if(e.isBot){let n=q(e.avatar);if(n){let i=document.createElement("img");i.className="orkify-msg-avatar",i.src=n,i.alt="",o.appendChild(i)}r=document.createElement("div"),r.className="orkify-msg-bubble";let p=document.createElement("div");p.className="orkify-msg-author",p.textContent=e.author,r.appendChild(p),o.appendChild(r)}if(e.content){let n=document.createElement("div");n.textContent=e.content,r.appendChild(n)}if(e.attachments)for(let n of e.attachments){let p=q(n.url);if(n.contentType==="application/json+lottie"){let i=document.createElement("div");i.className="orkify-msg-image orkify-lottie",i.style.width="200px",i.style.height="200px",r.appendChild(i),bt().then(f=>{let m=n.url.split(",")[1];f.loadAnimation({container:i,renderer:"svg",loop:!0,autoplay:!0,animationData:De(atob(m))})}).catch(()=>{i.textContent="(sticker)"})}else if(p&&n.contentType.startsWith("image/")){let i=document.createElement("div");i.className="orkify-img-wrap";let f=document.createElement("img");f.className="orkify-msg-image",f.src=p,f.alt=n.filename,f.loading="lazy",f.addEventListener("load",ue),i.appendChild(f);let m=document.createElement("div");m.className="orkify-img-actions";let u=document.createElement("button");u.className="orkify-img-btn",u.type="button",u.title="View full size",u.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',u.addEventListener("click",()=>et(p));let b=document.createElement("button");b.className="orkify-img-btn",b.type="button",b.title="Download",b.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',b.addEventListener("click",async()=>{try{let C=await(await fetch(p)).blob(),D=/^image\/(?:png|jpeg|gif|webp)$/.test(C.type)?C:new Blob([C],{type:"application/octet-stream"}),O=URL.createObjectURL(D),j=document.createElement("a");j.href=O,j.download=n.filename,j.click(),URL.revokeObjectURL(O)}catch{window.open(p,"_blank","noopener")}}),m.appendChild(u),m.appendChild(b),i.appendChild(m),r.appendChild(i)}else{let i=document.createElement("a");i.className="orkify-file-card",p&&(i.href=p),i.target="_blank",i.rel="noopener";let f=document.createElement("span");f.className="orkify-file-card-icon",f.textContent=qe(n.contentType),i.appendChild(f);let m=document.createElement("div");m.className="orkify-file-card-info";let u=document.createElement("div");if(u.className="orkify-file-card-name",u.textContent=n.filename,m.appendChild(u),n.size>0){let b=document.createElement("div");b.className="orkify-file-card-size",b.textContent=Ke(n.size),m.appendChild(b)}i.appendChild(m),r.appendChild(i)}}let c=document.createElement("div");return c.className="orkify-msg-time",c.textContent=new Date(e.timestamp).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}),r.appendChild(c),w.appendChild(o),w.scrollTop=w.scrollHeight,o}function ot(e){e.classList.remove("orkify-msg-failed");let t=e.querySelector(".orkify-msg-error");t&&t.remove()}function re(e,t){if(e.classList.add("orkify-msg-failed"),e.querySelector(".orkify-msg-error"))return;let o=document.createElement("div");o.className="orkify-msg-error",o.textContent="\u26A0 Failed to send \xB7 ";let r=document.createElement("button");r.type="button",r.textContent="Tap to retry",r.addEventListener("click",()=>{ot(e),t()}),o.appendChild(r),e.appendChild(o),w.scrollTop=w.scrollHeight}function ie(){let e={visitorName:V,visitorEmail:ce};return se&&ce===F&&(e.visitorHash=se),e}async function je(e){if(E)return;E=!0;let t=oe({content:"",attachments:[{url:e,filename:"gif",contentType:"image/gif",size:0}],author:V,timestamp:new Date().toISOString(),isBot:!1});try{let o=await fetch(`${z}/api/chat/send?widgetKey=${a}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({widgetKey:a,message:e,threadId:g,...ie()})});if(!o.ok)throw new Error("Send failed");let r=await o.json();r.threadId&&r.threadId!==g&&(g=r.threadId,localStorage.setItem(`${v}_thread`,r.threadId),K())}catch(o){console.error("[Orkify Chat] Send GIF error:",o),re(t,()=>je(e))}finally{E=!1}}async function Ie(e,t){if(!E){E=!0;try{let o=await fetch(`${z}/api/chat/send?widgetKey=${a}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({widgetKey:a,message:e,threadId:g,...ie()})});if(!o.ok)throw new Error("Send failed");let r=await o.json();r.threadId&&r.threadId!==g&&(g=r.threadId,localStorage.setItem(`${v}_thread`,r.threadId),K())}catch(o){console.error("[Orkify Chat] Send error:",o),re(t,()=>Ie(e,t))}finally{E=!1}}}async function Se(e){let t=e.value.trim();if(!t||E)return;E=!0,e.value="",e.style.height="auto";let o=oe({content:t,author:V,timestamp:new Date().toISOString(),isBot:!1});try{let r=await fetch(`${z}/api/chat/send?widgetKey=${a}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({widgetKey:a,message:t,threadId:g,...ie()})});if(!r.ok)throw new Error("Send failed");let c=await r.json();c.threadId&&c.threadId!==g&&(g=c.threadId,localStorage.setItem(`${v}_thread`,c.threadId),K())}catch(r){console.error("[Orkify Chat] Send error:",r),re(o,()=>Ie(t,o))}finally{E=!1}}async function Ne(e,t){if(!E){E=!0;try{let o=new FormData;o.append("file",e),a&&o.append("widgetKey",a);for(let[n,p]of Object.entries(ie()))o.append(n,p);g&&o.append("threadId",g);let r=await fetch(`${z}/api/chat/upload?widgetKey=${a}`,{method:"POST",body:o});if(!r.ok)throw new Error("Upload failed");let c=await r.json();c.threadId&&c.threadId!==g&&(g=c.threadId,localStorage.setItem(`${v}_thread`,c.threadId),K())}catch(o){console.error("[Orkify Chat] Upload error:",o),re(t,()=>Ne(e,t))}finally{E=!1}}}async function Ae(e){if(E)return;E=!0;let t=e.type.startsWith("image/")?URL.createObjectURL(e):"",o=oe({content:"",attachments:[{url:t,filename:e.name,contentType:e.type,size:e.size}],author:V,timestamp:new Date().toISOString(),isBot:!1});if(G=null,L){let r=L.querySelector(".orkify-file-preview-thumb");r&&URL.revokeObjectURL(r.src),L.remove(),L=null}try{let r=new FormData;r.append("file",e),a&&r.append("widgetKey",a);for(let[p,i]of Object.entries(ie()))r.append(p,i);g&&r.append("threadId",g);let c=await fetch(`${z}/api/chat/upload?widgetKey=${a}`,{method:"POST",body:r});if(!c.ok)throw new Error("Upload failed");let n=await c.json();n.threadId&&n.threadId!==g&&(g=n.threadId,localStorage.setItem(`${v}_thread`,n.threadId),K())}catch(r){console.error("[Orkify Chat] Upload error:",r),re(o,()=>Ne(e,o))}finally{E=!1,t&&URL.revokeObjectURL(t)}}function K(){g&&(T&&T.close(),$&&(clearTimeout($),$=null),T=new EventSource(`${z}/api/chat/stream?widgetKey=${a}&threadId=${encodeURIComponent(g)}`),T.onopen=()=>{Z=1e3},T.onmessage=e=>{try{let t=JSON.parse(e.data);t.type==="message"&&oe(t)}catch{}},T.onerror=()=>{T&&(T.close(),T=null),console.warn(`[Orkify Chat] SSE error, reconnecting in ${Z/1e3}s`),$=setTimeout(()=>{$=null,K()},Z),Z=Math.min(Z*2,Ye)})}async function rt(){if(g)try{let e=await fetch(`${z}/api/chat/history?widgetKey=${a}&threadId=${encodeURIComponent(g)}`);if(!e.ok){e.status===404&&(g=null,localStorage.removeItem(`${v}_thread`),w.querySelector(".orkify-loading")?.remove(),w.querySelector(".orkify-msg")||Le());return}let t=await e.json(),o=w.querySelector(".orkify-loading");if(o&&o.remove(),t.messages){for(let r of t.messages)oe(r);ue()}}catch(e){throw console.error("[Orkify Chat] History error:",e),e}}window.addEventListener("beforeunload",()=>{T&&T.close(),$&&clearTimeout($),fe&&clearInterval(fe),be.disconnect()}),Qe()}})();})();
