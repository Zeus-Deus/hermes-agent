"""Repro: the real model.options RPC on a cold picker and its selected session."""
import asyncio
import json
from urllib.parse import urlsplit

import pytest

from tests.gateway.fixtures.local_recovery_probe import rpc, websocket
from tests.gateway.test_session_busy_controls import CorrectionModel, owner

MODELS = {"gpt-6.2-sol": ("priority", "ultrafast"), "gpt-6.2-astra": ("priority",), "ordinary-model": ()}


@pytest.mark.platforms("linux")
def test_remote_catalog_matches_selected_route_without_a_profile_flag(tmp_path, monkeypatch):
    probes = []

    def models(self):
        url = urlsplit(self.path)
        if url.path not in ('/v1/models', '/v1/changed/models'):
            self.send_error(404)
            return
        if self.headers.get('Authorization') != 'Bearer fixture-hub':
            self.send_error(401)
            return
        probes.append(url.query)
        payload = ({'models': [{'slug': model, 'service_tiers': [{'id': t} for t in tiers]}
                               for model, tiers in MODELS.items()]} if url.query else
                   {'data': [{'id': model, 'object': 'model'} for model in MODELS]})
        data = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    monkeypatch.setattr(CorrectionModel, 'do_GET', models, raising=False)
    with owner(tmp_path) as (home, peer, desc):
        cfg = json.loads((home / 'config.yaml').read_text())
        cfg['providers'] = {'hub': {'api': f'http://127.0.0.1:{peer.server_port}/v1', 'transport': 'codex_responses',
                                    'api_key': 'fixture-hub', 'models': list(MODELS)}}
        cfg['model'] = {'default': 'unrelated', 'provider': 'openai'}
        (home / 'config.yaml').write_text(json.dumps(cfg))

        async def exercise():
            async with websocket(home, desc) as ws:
                async def offers(**params):
                    reply = await rpc(ws, 'model.options', explicit_only=True, **params)
                    assert 'result' in reply, reply.get('error')
                    row = next(x for x in reply['result']['providers'] if x['slug'] == 'hub')
                    caps = row.get('capabilities', {})
                    return row['is_current'], {m: (bool(caps.get(m, {}).get('fast')), bool(caps.get(m, {}).get('ultrafast'))) for m in MODELS}

                cold = await offers()
                assert cold == (False, dict.fromkeys(MODELS, (False, False))), cold
                assert not any(probes), 'opening an inactive picker must not query the speed catalog'

                async def speed(model, **kwargs):
                    reply = await rpc(ws, 'model.speed_options', provider='hub', model=model, **kwargs)
                    assert 'result' in reply, reply.get('error')
                    return reply['result']

                # A draft can inspect models before session.create without changing the default.
                assert await speed('gpt-6.2-sol') == {'fast': True, 'ultrafast': True}
                assert await speed('gpt-6.2-astra') == {'fast': True, 'ultrafast': False}
                assert await speed('ordinary-model') == {'fast': False, 'ultrafast': False}
                assert sum('client_version' in query for query in probes) == 1
                refused = await rpc(ws, 'model.speed_options', provider='hub', model='gpt-6.2-sol',
                                    base_url='https://example.invalid/v1')
                assert 'error' in refused
                wrong_owner = await rpc(ws, 'model.speed_options', provider='hub', model='gpt-6.2-sol', profile='other')
                assert 'error' in wrong_owner
                assert json.loads((home / 'config.yaml').read_text())['model']['provider'] == 'openai'
                created = await rpc(ws, 'session.create', source='gui', request_id='tier-view', model='gpt-6.2-sol', provider='custom:hub', toolsets=[])
                assert 'result' in created, created.get('error')
                sid = created['result']['session_id']
                active = await offers(session_id=sid)
                assert active == (True, {'gpt-6.2-sol': (True, True), 'gpt-6.2-astra': (True, False), 'ordinary-model': (False, False)}), active
                assert await speed('gpt-6.2-sol', session_id=sid) == {'fast': True, 'ultrafast': True}
                # Editing the saved route does not rebind a pinned session.
                cfg['providers']['hub']['api'] += '/changed'
                (home / 'config.yaml').write_text(json.dumps(cfg))
                before = len(probes)
                assert await speed('gpt-6.2-sol', session_id=sid) == {'fast': False, 'ultrafast': False}
                assert len(probes) == before
                assert not peer.requests
        asyncio.run(exercise())
