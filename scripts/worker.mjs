import {database} from '../lib/db.mjs';
import {runJobs} from '../lib/jobs.mjs';
import {sendGmail} from '../lib/google.mjs';
import {SNSClient,PublishCommand} from '@aws-sdk/client-sns';
const db=database();
const sns=new SNSClient({region:process.env.AWS_REGION||'eu-west-2'});
try{
 const result=await runJobs(db,async(channel,to,subject,body)=>{
  if(channel==='email')return sendGmail({to,subject,body});
  const r=await sns.send(new PublishCommand({PhoneNumber:to,Message:body,MessageAttributes:{'AWS.SNS.SMS.SMSType':{DataType:'String',StringValue:'Transactional'}}}));return r.MessageId;
 });
 console.log(JSON.stringify(result));
}finally{await db.end()}
