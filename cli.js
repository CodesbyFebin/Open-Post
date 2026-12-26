#!/usr/bin/env node
'use strict';
/**
 * One-shot runner for cron/systemd timers, and the receipt verifier.
 *   node cli.js tick              fill autopilot slots and dispatch due posts
 *   node cli.js verify <file>     check a Proof Ledger receipt offline (no store, no server)
 */
const fs = require('fs');
const { openStore } = require('./src/store');
const { OpenPost } = require('./src/service');
const receipts = require('./src/receipts');

(async () => {
  const cmd = process.argv[2] || 'tick';
  if (cmd === 'verify') {
    const file = process.argv[3];
    if (!file) { console.error('usage: node cli.js verify <receipt.json>'); process.exitCode = 1; return; }
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    const res = receipts.verifyReceipt(receipt);
    if (res.valid) console.log(`valid  ${receipt.id}  ${receipt.channelType}  remote=${receipt.remoteId || '-'}  delivered=${receipt.deliveredAt}`);
    else { console.log(`INVALID  ${file}: ${res.reason}`); process.exitCode = 1; }
    return;
  }
  const store = openStore(); const svc = new OpenPost({ store });
  if (cmd === 'tick') {
    if (svc.getAutopilot().enabled) console.log(`autopilot created ${(await svc.fillSlots()).length}`);
    const r = await svc.dispatchDue();
    console.log(`dispatched ${r.length}`);
  } else { console.error('usage: node cli.js tick | node cli.js verify <receipt.json>'); process.exitCode = 1; }
  store.close();
})();
