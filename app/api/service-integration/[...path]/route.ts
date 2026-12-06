import {env} from 'cloudflare:workers';
import {serviceIntegration} from '../../../../lib/service-integration';
import type {ServiceIntegrationEnv} from '../../../../lib/service-integration';
export const dynamic='force-dynamic';
const handle=(req:Request)=>serviceIntegration(req,env as ServiceIntegrationEnv);
export const GET=handle;
export const POST=handle;
