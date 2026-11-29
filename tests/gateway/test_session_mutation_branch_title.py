"""A branch made through ``session.mutate`` is the row the titler names from its first follow-up."""
import asyncio
import json
import sqlite3

import pytest
from websockets.asyncio.client import connect

from agent import title_generator
from persistence_assembly import open_persistence, profile_scope
from tests.gateway.test_native_http_auth import daemon, ticket


async def _branch(home, descriptor):
    async with connect(descriptor['api_origin'].replace('http:', 'ws:') + '/api/ws', subprotocols=[
            'hermes-gateway-v1', 'hermes-gateway-ticket.' + ticket(home, descriptor, 'interactive')]) as ws:
        async def rpc(method, **params):
            await ws.send(json.dumps({'id': 1, 'method': method, 'params': params}))
            while True:
                result = json.loads(await ws.recv())
                if result.get('id') == 1:
                    return result
        created = await rpc('session.create', request_id='branch-owner', source='gui', toolsets=[])
        parent = created['result']['session_id']
        response = await rpc('session.mutate', session_id=parent, request_id='branch', expected_revision=0,
                             expected_generation=0, operation='branch', payload={})
        assert 'result' in response, response
        return parent, response['result']['branched_session_id']


@pytest.mark.platforms("linux")
def test_mutation_branch_waits_for_its_first_followup(tmp_path):
    with daemon(tmp_path) as (home, descriptor):
        parent, child = asyncio.run(_branch(home, descriptor))
    with sqlite3.connect(home / 'state.db') as conn:
        title, source = conn.execute('SELECT title, title_source FROM sessions WHERE id=?', (child,)).fetchone()
    # The owner stores the inherited name as the placeholder provenance, nothing else.
    assert title and source == 'derived'
    db = open_persistence(profile_scope(home=home))
    try:
        assert title_generator._pending_branch_title(db, child, persistence=db) == title
        assert title_generator._pending_branch_title(db, parent, persistence=db) is None
    finally:
        db.close()
