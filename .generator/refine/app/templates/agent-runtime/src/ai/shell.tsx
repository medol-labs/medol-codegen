import {lazy,Suspense,type PropsWithChildren} from 'react';
import configuration from './assistants.custom.json';
import manifest from './capabilities.generated.json';
const Provider=lazy(()=>import('./provider').then(module=>({default:module.AgentProvider})));
export function AgentShell({children}:PropsWithChildren) {
  if(!manifest.assistants.some(a=>'definition' in a) && (!configuration.enabled || !configuration.profiles.length))return <>{children}</>;
  return <Suspense fallback={<div role="status" className="p-4">Loading workspace…</div>}><Provider>{children}</Provider></Suspense>;
}
