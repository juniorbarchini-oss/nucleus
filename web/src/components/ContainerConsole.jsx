import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { consoleWsUrl } from '../lib/api.js';
import { Banner } from './Ui.jsx';
import { Icon } from './Icons.jsx';

export function ContainerConsole({ server, vmid, appName, disabled, reason }) {
  const hostRef = useRef(null);
  const [connState, setConnState] = useState('connecting');
  const [message, setMessage] = useState('Opening terminal session…');
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (disabled || !hostRef.current) return undefined;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace",
      fontSize: 13,
      theme: {
        background: '#0c0b0a',
        foreground: '#f0ebe3',
        cursor: '#2fd0b5',
        selectionBackground: 'rgba(47, 208, 181, 0.28)',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current);
    try { fit.fit(); } catch {}

    setConnState('connecting');
    setMessage('Connecting to container console…');

    const ws = new WebSocket(consoleWsUrl(server, vmid));
    ws.binaryType = 'arraybuffer';
    const encoder = new TextEncoder();

    const sendResize = () => {
      try {
        fit.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ resize: [term.cols, term.rows] }));
        }
      } catch {}
    };

    const dataSub = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encoder.encode(data));
      }
    });

    ws.onopen = () => sendResize();
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.state === 'ready') {
            setConnState('ready');
            setMessage(msg.message || `Connected to ${appName}`);
            sendResize();
          } else if (msg.state === 'closed') {
            setConnState('closed');
            setMessage(msg.message || 'Console session closed.');
          } else if (msg.state === 'error') {
            setConnState('error');
            setMessage(msg.message || 'Console reported an error.');
          }
        } catch {}
      } else if (ev.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(ev.data));
      }
    };
    ws.onerror = () => {
      setConnState('error');
      setMessage('WebSocket connection failed.');
    };
    ws.onclose = () => {
      setConnState((prev) => (prev === 'error' ? prev : 'closed'));
    };

    const onResize = () => sendResize();
    window.addEventListener('resize', onResize);

    return () => {
      window.removeEventListener('resize', onResize);
      dataSub.dispose();
      // A late event of this socket must not change what the next one shows.
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try { ws.close(); } catch {}
      term.dispose();
    };
  }, [server, vmid, appName, disabled, nonce]);

  if (disabled) {
    return (
      <Banner tone="warn" title="Console unavailable">
        {reason || 'The container console is disabled while an operation is running or while the host is unreachable.'}
      </Banner>
    );
  }

  return (
    <div className="console-frame">
      <div className="console-head">
        <div className="row">
          <Icon.Terminal />
          <span className={`status ${connState === 'ready' ? 'good' : connState === 'error' ? 'bad' : connState === 'closed' ? 'off' : 'info pulse'}`}>
            {connState}
          </span>
          <span className="small muted">{message}</span>
        </div>
        <button type="button" className="btn sm" onClick={() => setNonce((n) => n + 1)}>
          <Icon.Refresh /> Reconnect
        </button>
      </div>
      <div ref={hostRef} className="console-xterm" aria-label={`Terminal console for ${appName}`} />
    </div>
  );
}
