import { handleDemo } from '@/lib/demo-bff';

export const dynamic = 'force-dynamic';

export const GET = (request: Request) => handleDemo(request, { method: 'GET', tail: '' });
export const POST = (request: Request) => handleDemo(request, { method: 'POST', tail: '', needsKey: true });
