import pg from 'pg';
let pool;
export function database(){
 if(!process.env.DATABASE_URL) throw Error('DATABASE_URL missing');
 return pool??=new pg.Pool({connectionString:process.env.DATABASE_URL,max:3,idleTimeoutMillis:10000});
}
export async function transaction(db,fn){
 const c=await db.connect();
 try{await c.query('BEGIN');const result=await fn(c);await c.query('COMMIT');return result;}
 catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
