export default {
  async fetch(_request, env) {
    const row = await env.DB.prepare('SELECT id, marker FROM recovery_baseline WHERE id = 1').first();
    return Response.json({
      versionLabel: env.VERSION_LABEL,
      database: row?.id === 1 ? 'connected' : 'disconnected',
      marker: row?.marker ?? null,
    });
  },
};
