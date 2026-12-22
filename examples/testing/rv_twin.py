"""Standard-library CONNECT command client; use with twin.test_scope('name')."""
import json
import os
import re
import time
from contextlib import contextmanager
from urllib.request import Request, urlopen


class Twin:
    def __init__(self, base_url='http://127.0.0.1:5100', timeout_sec=120, tab=None):
        self.base_url = base_url.rstrip('/')
        self.timeout_sec = timeout_sec
        self.tab = tab
        self.scope = None
        self.headers = {'Content-Type': 'application/json'}
        if os.environ.get('RV_CONNECT_KEY'):
            self.headers['X-API-Key'] = os.environ['RV_CONNECT_KEY']

    def command(self, door, command, args):
        body = {'door': door, 'command': command, 'args': args}
        if self.tab is not None:
            body['tab'] = self.tab
        deadline = time.monotonic() + self.timeout_sec
        request = Request(self.base_url + '/web/command',
                          data=json.dumps(body).encode('utf-8'), headers=self.headers)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('Command deadline exceeded; server job may still run')
            with urlopen(request, timeout=remaining) as response:
                status = response.status
                reply = json.load(response)
            if reply.get('ok') is not True:
                raise RuntimeError('Command refused: ' + str(reply))
            if status != 202:
                return reply['result']
            job_id = reply.get('jobId', '')
            if not re.fullmatch(r'[0-9a-fA-F]{32}', job_id):
                raise RuntimeError('Invalid jobId')
            time.sleep(min(0.2, max(0, deadline - time.monotonic())))
            request = Request(self.base_url + '/web/command/jobs/' + job_id,
                              headers=self.headers)

    def wait_signal(self, name, value, op='==', timeout_sec=10):
        return self.command('query', 'sim.waitFor',
                            {'signal': name, 'value': value, 'op': op, 'timeoutSec': timeout_sec})

    def _scope(self):
        if self.scope is None:
            raise RuntimeError('Open a test_scope first')
        return self.scope

    def force(self, name, value):
        return self.command('execute', 'signal.force',
                            {'name': name, 'value': value, 'scope': self._scope()})

    def unforce_all(self):
        return self.command('execute', 'signal.unforceAll', {'scope': self._scope()})

    def press(self, button, panel=None, hold_ms=300):
        args = {'button': button, 'holdMs': hold_ms}
        if panel is not None:
            args['panel'] = panel
        return self.command('execute', 'operatorPanel.press', args)

    @contextmanager
    def test_scope(self, name):
        if self.scope is not None:
            raise RuntimeError('Nested scopes are not supported')
        result = self.command('execute', 'test.scope.begin', {'name': name})
        token = result['token']
        self.scope = token
        try:
            yield self
        finally:
            try:
                result = self.command('execute', 'test.scope.end', {'token': token})
                if result.get('leftovers'):
                    raise RuntimeError('Scope cleanup leftovers: ' + str(result['leftovers']))
            finally:
                self.scope = None
