#!/usr/bin/env node
import { BridgeClient } from "../build/bridge/client.js";

async function main() {
  const bridge = new BridgeClient();
  const res = await bridge.ping(10_000);
  if (res.alive) {
    console.log(`PixInsight bridge is ALIVE (mode=${res.mode}).`);
    console.log(`Open images: ${res.imageCount ?? 0}`);
    if (res.watcherState) {
      console.log('Bridge state:', JSON.stringify(res.watcherState, null, 2));
    }
    process.exit(0);
  } else {
    console.error(`PixInsight bridge did not respond (mode=${res.mode}).`);
    if (res.error) console.error('Error:', res.error);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
