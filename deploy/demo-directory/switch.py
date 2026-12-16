"""Controlled demo promotion. No production target, stored database credentials or client tokens."""
import concurrent.futures
import json
import os
import pathlib
import subprocess
import tempfile
import time
import sys
import signal

os.umask(0o077)
if not all(os.environ.get(k)==v for k,v in {
    'GITHUB_ACTIONS':'true','GITHUB_REPOSITORY':'ChurchApps/Api','GITHUB_REF':'refs/heads/main',
    'AWS_REGION':'us-east-2'}.items()):
    sys.exit('Requires demo workflow on main')
expected={'api-demo-'+k for k in ['web','socket','mcpAuthorizer','migrate','timer15Min','timerMidnight','timerScheduledTasks','timerWebhooks','sesFeedback']}
def aws(*args):
    r=subprocess.run(['aws',*args,'--output','json'],capture_output=True,text=True)
    if r.returncode: raise RuntimeError('AWS operation failed: '+args[0]+' '+args[1])
    return json.loads(r.stdout.strip() or '{}')
def functions():
    names=aws('cloudformation','list-stack-resources','--stack-name','api-demo','--query',
              "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function'].PhysicalResourceId")
    if set(names)!=expected: raise RuntimeError('Review changed demo function list')
    return sorted(names)
def config(name):
    result=aws('lambda','get-function-configuration','--function-name',name)
    env=result['Environment']['Variables']
    if env.get("STAGE")!="demo" or env.get("ENVIRONMENT")!="demo" or result.get("LastUpdateStatus")!="Successful":
        raise RuntimeError('Unexpected stage or update in progress: '+name)
    return result
def concurrency(name):
    return aws('lambda','get-function-concurrency','--function-name',name).get('ReservedConcurrentExecutions')
def parallel(fn,items):
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool: return list(pool.map(fn,items))
def promote(work):
    names=functions()
    snapshot=dict(zip(names,parallel(config,names)))
    if any(x is not None for x in parallel(concurrency,names)): raise RuntimeError("Existing reservations require inspection")
    for name,cfg in snapshot.items():
        env=cfg["Environment"]["Variables"]
        if env.get('DEMO_DIRECTORY_SQLITE') or not env.get('MEMBERSHIP_CONNECTION_STRING','').startswith('mysql://'): raise RuntimeError("Expected MySQL demo directory")
        if name!='api-demo-migrate' and cfg['Timeout']>300: raise RuntimeError('Drain timeout changed')
    if aws('cloudformation','list-stacks','--query',"StackSummaries[?StackName=='api-demo-directory' && StackStatus!='DELETE_COMPLETE'].StackName"): raise RuntimeError('Inspect existing directory stack before retry')
    def update(name,forward):
        old=snapshot[name]
        env=old['Environment']['Variables']
        if forward: env={**{k:v for k,v in env.items() if not k.endswith('_CONNECTION_STRING')},'DEMO_DIRECTORY_SQLITE':'1'}
        path=work/(name+'.json')
        path.write_text(json.dumps({'Variables':env}))
        cfg=aws('lambda','get-function-configuration','--function-name',name)
        if cfg['CodeSha256']!=old['CodeSha256']: raise RuntimeError("Unexpected release change")
        if cfg['Environment']['Variables']!=env:
            aws('lambda','update-function-configuration','--function-name',name,'--revision-id',cfg['RevisionId'],'--environment','file://'+str(path))
        aws('lambda','wait','function-updated-v2','--function-name',name)
        if config(name)['Environment']['Variables']!=env: raise RuntimeError("Configuration mismatch")
    def block(name):
        aws('lambda','put-function-concurrency','--function-name',name,'--reserved-concurrent-executions','0')
        if concurrency(name)!=0:raise RuntimeError("Demo not paused")
    def resume(name):
        for i in range(3):
            try:
                if concurrency(name)==0: aws('lambda','delete-function-concurrency','--function-name',name)
                if concurrency(name) is None:return
            except RuntimeError: time.sleep(2)
        raise RuntimeError('Demo concurrency did not resume for '+name)
    changing=False
    try:
        parallel(block,names)
        # The serialized demo deployment has completed its synchronous migration invocation.
        print("Demo requests paused. Draining web, socket and timer handlers.",flush=True)
        time.sleep(305)
        try:
            subprocess.run(['bash','tools/shared-trial/tenants-run.sh'],check=True)
        except BaseException:
            subprocess.run(['bash','tools/shared-trial/tenants-run.sh','restore'],check=True)
            raise
        subprocess.run(['node','--import','tsx','deploy/demo-directory/seed.mjs',str(work)],check=True)
        subprocess.run(['bash','deploy/demo-directory/provision.sh',str(work)],check=True)
        if any(x!=0 for x in parallel(concurrency,names)): raise RuntimeError("Fence changed")
        changing=True
        parallel(lambda n:update(n,True),names)
        changing=False
        print("All demo configurations verified with no MySQL URLs.",flush=True)
    finally:
        # Never activate two directory writers. Roll configuration back only BEFORE admitting traffic.
        if changing: parallel(lambda n:update(n,False),names)
        parallel(resume,names)
        print("Restored demo traffic.",flush=True)

def cancel(signum,frame):
    raise InterruptedError("Demo cutover cancelled")
signal.signal(signal.SIGTERM,cancel)
with tempfile.TemporaryDirectory(dir=os.environ['RUNNER_TEMP']) as root:
    promote(pathlib.Path(root))
