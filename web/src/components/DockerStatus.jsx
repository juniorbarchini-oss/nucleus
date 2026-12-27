import React from 'react';
import { dockerTone } from '../lib/format.js';

export function DockerStatus({ app }) {
  return (
    <span className={`status ${dockerTone(app)}`}>
      {app.status}{app.health && app.health !== 'healthy' ? ` · ${app.health}` : ''}
    </span>
  );
}
