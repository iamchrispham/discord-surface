#!/usr/bin/env python3
"""Test-only lock history and readback for the real successor gate."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import signal
import time
from urllib.parse import urlsplit


def main():
    signal.alarm(5)
    parser = argparse.ArgumentParser()
    parser.add_argument('--repo', required=True)
    parser.add_argument('--vendor', required=True, choices=['codex'])
    parser.add_argument('verb', choices=['identity', 'inspect', 'claim', 'release', 'steal'])
    parser.add_argument('owner', nargs='?')
    parser.add_argument('note', nargs='?', default='')
    args = parser.parse_args()

    lock_file = Path(os.environ['CONDUCTOR_LOCK_FILE'])
    repo = urlsplit(args.repo)
    repo_key = repo.netloc + repo.path.rstrip('/').removesuffix('.git')
    stem = f"conductor-{repo_key.replace('/', '-')}-{args.vendor}"
    identity = {
        'repo_key': repo_key,
        'vendor': args.vendor,
        'beacon': str(lock_file.with_name(stem + '.md')),
        'checkpoint': str(lock_file.with_name(stem + '-checkpoint.md')),
    }
    if args.verb == 'identity':
        print(json.dumps(identity))
        return

    document = json.loads(lock_file.read_text()) if lock_file.exists() else {'repos': {}}
    vendors = document['repos'].setdefault(repo_key, {'vendors': {}})['vendors']
    slot = vendors.setdefault(args.vendor, {
        'state': 'FREE', 'vendor': args.vendor, 'beacon': identity['beacon'], 'history': [],
    })
    if args.verb == 'inspect':
        print(json.dumps({'repo_key': repo_key, 'vendor': args.vendor, 'slot': slot}))
        return

    if not args.owner:
        parser.error(f'{args.verb} requires an owner')
    held = slot['state'] == 'HELD'
    now = time.time()
    if args.verb == 'claim' and held:
        parser.error('slot already held')
    if args.verb == 'release' and (not held or slot['owner'] != args.owner):
        parser.error('only the holder can release')
    if args.verb == 'steal':
        stale_seconds = int(os.environ['CONDUCTOR_STALE_MIN']) * 60
        if not held or slot['owner'] == args.owner or now - slot['beat'] < stale_seconds:
            parser.error('steal requires a different, stale holder')

    if args.verb == 'release':
        slot.update(state='RELEASED', owner=None, socket=None, claims='')
    else:
        slot.update(state='HELD', owner=args.owner)
    slot.update(beat=int(now), note=args.note)
    slot['history'].append({
        'at': datetime.fromtimestamp(now, timezone.utc).isoformat(),
        'verb': args.verb, 'who': args.owner, 'note': args.note,
    })
    lock_file.write_text(json.dumps(document))
    lock_file.chmod(0o600)


if __name__ == '__main__':
    main()
