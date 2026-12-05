import { createApp, ah, requireInternal } from '../common/http.ts';
import { addHealth, listen } from '../common/service.ts';
import { clock } from '../common/clock.ts';
import { faults } from '../common/faults.ts';
import { mountGateway, resetGateway } from './gateway.ts';
import { mountMessaging, resetMessaging } from './messaging.ts';
import { mountDepartments, resetDepartments } from './departments.ts';
import { mountHub } from './hub.ts';

// One process hosts all external-party simulators: payment gateway, SMS vendor,
// WhatsApp vendor, department endpoints and the scanning hub uploader.
// Each has fault switches (GET/PUT /faults/:area) to inject the failures in the brief.
await clock.start();
const app = createApp();
addHealth(app);

mountGateway(app);
mountMessaging(app);
mountDepartments(app);
mountHub(app);

app.get('/faults', ah(async (_req, res) => res.json(await faults.all())));
app.put('/faults/:area', ah(async (req, res) => { await faults.set(req.params.area as string, req.body ?? {}); res.json({ ok: true }); }));
app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  await resetGateway(); await resetMessaging(); await resetDepartments(); await faults.clearAll();
  res.json({ ok: true });
}));

listen(app);
