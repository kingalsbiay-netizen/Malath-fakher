const {Client}=require('pg');
const c=new Client({connectionString:process.env.APP_DATABASE_URL});
c.connect().then(async()=>{ await c.query("SELECT set_config('app.tenant_id','00000000-0000-7000-8000-000000000001',false)"); await c.query("SELECT set_config('app.bypass_branch','on',false)"); await c.query("SELECT set_config('app.branch_ids','',false)"); const r=await c.query('SELECT sum(total_units) AS s FROM v_dashboard_daily'); console.log('sum',r.rows[0].s); c.end(); }).catch(e=>{console.error(e.message);c.end();});
