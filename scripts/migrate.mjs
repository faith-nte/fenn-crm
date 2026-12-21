import pg from 'pg';
import {readFile} from 'node:fs/promises';
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
const c=await pool.connect();
try{
 await c.query('BEGIN');
 await c.query('SELECT pg_advisory_xact_lock(18290417)');
 await c.query('CREATE TABLE IF NOT EXISTS schema_migrations(version text PRIMARY KEY, applied_at timestamptz DEFAULT now())');
 const v='001_initial';
 if(!(await c.query('SELECT version FROM schema_migrations WHERE version=$1',[v])).rowCount){
  await c.query(await readFile(new URL('../db/001_initial.sql',import.meta.url),'utf8'));
  await c.query('INSERT INTO schema_migrations(version) VALUES ($1)',[v]);
 }
 await c.query('COMMIT'); console.log('Migrations applied');
}catch(e){await c.query('ROLLBACK');throw e}finally{c.release();await pool.end()}
