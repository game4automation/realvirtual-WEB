# Commissioning pipeline examples

`run-tests.ps1` is the single pipeline entry point. `github-actions.yml` and
`gitlab-ci.yml` call it on a self-hosted Windows runner and retain JUnit output;
GitLab also displays it as a test report. Configure the runner variable
`CONNECT_EXE` with the installed executable path. Copy the chosen YAML into your
CI configuration. Use Windows PowerShell 5.1 or later.

Quick start (from the repository root):

```powershell
$connect = 'C:\realvirtual\realvirtual-Connect.exe'
$project = 'prj_sample'
$document = 'doc_demorealvirtualweb_7l7hfw'
$root = (Resolve-Path ./public/demo-realvirtual).Path
$junit = Join-Path $PWD 'out/junit.xml'
$port = 5100
# Register CONNECT and make the project available to its viewer first.
# Reserve this gateway/port for this runner; do not run concurrent clients.
# Configure credentials in the runner environment, never in the YAML.
./examples/testing/run-tests.ps1 -ConnectExe $connect -Project $project -ProjectRoot $root -Document $document -JUnit $junit -Port $port
# The process returns CONNECT's exit code and stops the headless service.
```

A cold start leaves the gateway it started running on that port after the run
(only the headless viewer is stopped); the next run reuses it. End that process
in the runner's cleanup step if the machine must be left without it.

The gateway must be registered and reachable on loopback, or accessed with an
accepted API key. The helpers read `RV_CONNECT_KEY` from the environment.
Remote REST clients also need the gateway's remote-client permission. MCP must
be enabled and a normal viewer tab must have AI control enabled for REST calls.
The CLI uses the existing headless test channel and its signal-class ceiling.
The installed viewer must include the demo test file (or pass `-Tests` for your
own cases). `-ProjectRoot` locates input files; it does not deploy the viewer.
`-Document` is required and selects the document in that project.

Exit codes: **0** pass (including skipped), **2** failed/errored tests, **3** run
error, **10-27** startup failure (27 includes `DOCUMENT_REQUIRED`), **1** unclassified startup failure. Cleanup
failures emit a warning while preserving the test process exit code. Preflight
errors fail before starting a service. An already active service is refused;
the runner must have exclusive use of the port throughout the invocation.
The demo smoke case only waits 0.1 simulation seconds: the repository's text
metadata does not establish a certainly-true signal assertion.

`rv_twin.py` (Python 3 standard library) and `rv-twin.psm1` expose `wait_signal`,
`force`, `unforce_all` and `press`. Both accept a base URL (default
`http://127.0.0.1:5100`) and optional tab identity, use the query/execute doors,
and poll HTTP 202 jobs. They are source examples, not installed packages.

```python
from rv_twin import Twin
twin = Twin()
with twin.test_scope('interlock'):
    twin.force('EStop', True)  # Substitute signals verified in your own model.
    twin.wait_signal('MotorOn', False)
```

```powershell
Import-Module ./examples/testing/rv-twin.psm1
$twin = New-RvTwin
Invoke-RvTestScope $twin 'interlock' {
    param($t)
    force $t 'EStop' $true
    wait_signal $t 'MotorOn' $false
}
```

Scopes always end in `finally` and report cleanup leftovers. They revert booked
forces, not the whole simulation. `press` uses `operatorPanel.press` with its
bounded hold time; the command's edit-class policy still applies, and it is not
allowed in headless test-case steps. A client timeout does not cancel the server
job; inspect the viewer and cleanup status before continuing after a timeout.
