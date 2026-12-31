import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { Banner, Modal, Spinner } from './Ui.jsx';

export function NotificationsTab({ onNotify }) {
  const [configured, setConfigured] = useState(null);
  const [webhook, setWebhook] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api.get('/api/notifications');
      setConfigured(Boolean(data?.discord));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const busy = loading || saving || testing || removing;

  const saveWebhook = async (e) => {
    e.preventDefault();
    const value = webhook.trim();
    if (!value || busy) return;
    setSaving(true);
    setError('');
    try {
      const data = await api.post('/api/notifications', { discord: value });
      setConfigured(Boolean(data?.discord));
      setWebhook('');
      onNotify?.('Discord webhook saved after sending a test message.', 'good');
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const sendTest = async () => {
    if (!configured || busy) return;
    setTesting(true);
    setError('');
    try {
      await api.post('/api/notifications/test', {});
      onNotify?.('Test message sent to Discord.', 'good');
    } catch (err) {
      setError(err.message);
    } finally {
      setTesting(false);
    }
  };

  const removeWebhook = async () => {
    if (!configured || removing) return;
    setRemoving(true);
    setError('');
    try {
      const data = await api.del('/api/notifications');
      setConfigured(Boolean(data?.discord));
      setWebhook('');
      setConfirmRemove(false);
      onNotify?.('Discord webhook removed.', 'good');
    } catch (err) {
      setError(err.message);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="panel panel-narrow">
      <div className="panel-title">
        <span>Discord notifications</span>
        {configured !== null && (
          <span className={`tag ${configured ? 'good' : ''}`}>
            {configured ? 'Configured' : 'Not configured'}
          </span>
        )}
      </div>

      <p className="small muted" style={{ marginBottom: 14 }}>
        Nucleus sends one message when new security updates appear on a Debian system, and one when a new Debian container is found.
      </p>

      {error && <div className="mb-12"><Banner tone="bad">{error}</Banner></div>}

      {configured && (
        <div className="mb-12">
          <Banner tone="good" title="Webhook saved">
            The address is kept secret and is never shown again. Paste a new webhook below to replace it, send a test message, or remove it.
          </Banner>
        </div>
      )}

      <form className="field-stack" onSubmit={saveWebhook}>
        <div className="field">
          <label htmlFor="discord-webhook">{configured ? 'Replace Discord webhook URL' : 'Discord webhook URL'}</label>
          <input
            id="discord-webhook"
            type="password"
            autoComplete="new-password"
            placeholder="https://discord.com/api/webhooks/..."
            value={webhook}
            onChange={(e) => setWebhook(e.target.value)}
            disabled={busy}
            required
          />
          <span className="help">
            A test message is sent before saving. Once saved, the address is cleared and never shown again.
          </span>
        </div>

        <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'space-between' }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button type="submit" className="btn primary" disabled={busy || !webhook.trim()}>
              {saving ? <><Spinner size={13} /> Saving…</> : configured ? 'Replace & test' : 'Save & test'}
            </button>
            {configured && (
              <button type="button" className="btn" disabled={busy} onClick={sendTest}>
                {testing ? <><Spinner size={13} /> Sending…</> : 'Send test'}
              </button>
            )}
          </div>
          {configured && (
            <button type="button" className="btn danger" disabled={busy} onClick={() => setConfirmRemove(true)}>
              Remove
            </button>
          )}
        </div>
      </form>

      <Modal
        open={confirmRemove}
        onClose={() => { if (!removing) setConfirmRemove(false); }}
        closeDisabled={removing}
        title="Remove Discord webhook?"
        subtitle="Notifications will stop until you add a webhook again."
        footer={(
          <>
            <button type="button" className="btn" disabled={removing} onClick={() => setConfirmRemove(false)}>Cancel</button>
            <button type="button" className="btn danger primary" disabled={removing} onClick={removeWebhook}>
              {removing ? <><Spinner size={13} /> Removing…</> : 'Remove webhook'}
            </button>
          </>
        )}
      >
        <p className="small muted">
          Nucleus will forget the stored webhook URL. You can paste a new one at any time.
        </p>
      </Modal>
    </div>
  );
}
