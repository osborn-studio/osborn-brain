#!/usr/bin/env python3
"""Local source packets, evidence checks, and create-only curated JSON artifacts."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

VERSION = '0.8.0-osborn.2'
LIMIT = 2 * 1024 * 1024
ARRAYS = ('topics', 'projects', 'entities', 'concept_candidates', 'next_actions', 'related_notes', 'review_queue')
FIELDS = {'schema_version', 'skill_version', 'source', 'provider', 'model', 'kind', 'summary', 'relevance', 'claims', *ARRAYS}


class Conflict(Exception):
    pass


def read_bounded(path):
    with Path(path).open('rb') as stream:
        raw = stream.read(LIMIT + 1)
    if len(raw) > LIMIT:
        raise ValueError('Input exceeds 2 MiB; split or select a smaller source explicitly')
    return raw


def packet(source):
    path = Path(source).resolve(strict=True)
    if path.suffix.lower() != '.md' or not path.is_file():
        raise ValueError('Source must be a local Markdown file')
    raw = read_bounded(path)
    text = raw.decode('utf-8')
    if not text.strip():
        raise ValueError('Source is empty')
    return {'source_id': hashlib.sha256(str(path).encode()).hexdigest(),
            'content_hash': hashlib.sha256(raw).hexdigest(), 'filename': path.name,
            'content': text}


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def validate(source, result):
    data = packet(source)
    if not isinstance(result, dict) or set(result) != FIELDS:
        raise ValueError('Result must have exactly the documented top-level fields')
    if type(result['schema_version']) is not int or result['schema_version'] != 1 or result['skill_version'] != VERSION:
        raise ValueError('Schema or skill version mismatch')
    expected = {k: data[k] for k in ('source_id', 'content_hash', 'filename')}
    if result['source'] != expected:
        raise ValueError('Source identity/hash mismatch: source changed or wrong packet')
    for field in ('summary', 'relevance', 'provider', 'model'):
        if not nonempty(result[field]):
            raise ValueError('Missing nonempty field: ' + field)
    if result['kind'] not in ('article', 'personal_note', 'project', 'transcript', 'research', 'other'):
        raise ValueError('Unknown source kind')
    for field in ARRAYS:
        if not isinstance(result[field], list) or not all(nonempty(x) for x in result[field]):
            raise ValueError('Expected a string array: ' + field)
    claims = result['claims']
    if not isinstance(claims, list):
        raise ValueError('Claims must be an array')
    if not claims and not result['review_queue']:
        raise ValueError('No claims: explain insufficient evidence in review_queue')
    for claim in claims:
        if not isinstance(claim, dict) or set(claim) != {'claim', 'quote', 'epistemic_type'}:
            raise ValueError('Malformed claim')
        if not nonempty(claim['claim']) or not nonempty(claim['quote']):
            raise ValueError('Claim and quote must be nonempty')
        if claim['quote'] not in data['content']:
            raise ValueError('Evidence quote does not occur in source')
        if claim['epistemic_type'] not in ('source_claim', 'interpretation', 'implication'):
            raise ValueError('Unknown epistemic type')
    return data


def commit(source, result, output):
    data = validate(source, result)
    directory = Path(output).resolve()
    # Artifact directory is operator-controlled; no model-supplied path is followed.
    directory.mkdir(parents=True, exist_ok=True)
    lock = directory / '.curator.lock'
    # O_EXCL is portable; an interrupted process leaves a visible stale lock.
    # An operator must verify no writer is active before removing that lock.
    try:
        lock_fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise Conflict('Output lock exists; check active/stale writer before retrying')
    temporary = None
    try:
        with os.fdopen(lock_fd, 'w') as held:
            held.write(str(os.getpid()))
        # Detect a source edit between initial validation and entering the write lock.
        validate(source, result)
        name = f"{data['source_id']}-{data['content_hash']}-{VERSION}.curated.json"
        destination = directory / name
        content = (json.dumps(result, ensure_ascii=False, sort_keys=True, indent=2) + '\n').encode()
        if destination.exists() or destination.is_symlink():
            if destination.is_symlink() or destination.read_bytes() != content:
                raise Conflict('Existing artifact differs; refusing replacement')
            return {'status': 'existing', 'artifact': str(destination)}
        fd, temporary = tempfile.mkstemp(prefix='.curator-', suffix='.tmp', dir=directory)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.link(temporary, destination)
        except FileExistsError:
            raise Conflict('Concurrent artifact appeared; refusing replacement')
        return {'status': 'created', 'artifact': str(destination)}
    finally:
        if temporary is not None:
            Path(temporary).unlink(missing_ok=True)
        lock.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['prepare', 'validate', 'commit'])
    parser.add_argument('--source', required=True)
    parser.add_argument('--result')
    parser.add_argument('--output')
    args = parser.parse_args()
    if args.command == 'prepare':
        result = packet(args.source)
    else:
        if not args.result:
            parser.error('--result is required')
        generated = json.loads(read_bounded(args.result))
        if args.command == 'validate':
            validate(args.source, generated)
            result = {'status': 'valid', 'semantic_entailment_checked': False}
        else:
            if not args.output:
                parser.error('--output is required')
            result = commit(args.source, generated, args.output)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Conflict as error:
        print(str(error), file=sys.stderr)
        sys.exit(2)
    except (ValueError, OSError, TypeError, KeyError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
