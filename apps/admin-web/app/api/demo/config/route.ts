import { handleDemo } from '@/lib/demo-bff';

export const dynamic = 'force-dynamic';

export const GET = (request: Request) => handleDemo(request, { method: 'GET', tail: 'config' });
