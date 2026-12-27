import React, { useEffect, useState } from 'react';
import { APP_NAME } from '../lib/brand.js';
import { fmtWaitSeconds } from '../lib/format.js';
import { dockerLogsCommand } from '../lib/version.js';
import { BrandLogo, BrandWatermark } from './Icons.jsx';
import { Banner, CopyButton, Spinner } from './Ui.jsx';

export function RestartScreen({ name, startedAt, timedOut, onCheckAgain, onNotify }) {
  const [now, setNow] = useState(() => Date.now());
  const logsCmd = dockerLogsCommand(name);

  useEffect(() => {
    if (timedOut) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [timedOut, startedAt]);

  const elapsed = fmtWaitSeconds(startedAt, now);

  return (
    <div className="login-screen">
      <BrandWatermark variant="login" />
      <div className="signin-card restart-card" role="status" aria-live="polite">
        <div className="restart-head">
          <BrandLogo large />
          <div>
            <h1>{timedOut ? `${APP_NAME} did not come back` : `${APP_NAME} is restarting…`}</h1>
            {!timedOut && (
              <p className="small muted">Waiting for the console to come back online. This page will reload automatically.</p>
            )}
          </div>
        </div>

        {!timedOut ? (
          <div className="working-box">
            <Spinner size={20} />
            <div className="working-copy">
              <span className="working-text">{APP_NAME} is restarting…</span>
              <span className="working-note">Checking /api/health every 2 seconds</span>
            </div>
            {elapsed && <span className="working-time" aria-hidden="true">{elapsed}</span>}
          </div>
        ) : (
          <div className="field-stack">
            <Banner tone="warn" title="No response after 5 minutes">
              The update may still be finishing or may have stopped with an error. Check the container logs on the server.
            </Banner>
            <div className="cmd-block">
              <div className="cmd-block-head">
                <span>Container logs</span>
                <CopyButton value={logsCmd} label="Copy" className="cmd-copy-btn" onNotify={onNotify} />
              </div>
              <pre>{logsCmd}</pre>
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="btn primary" onClick={onCheckAgain}>Check again</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
