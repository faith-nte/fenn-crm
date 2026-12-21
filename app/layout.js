import './style.css';
export const metadata={title:'Fenn CRM',description:'Fenn Digital appointments'};
export default function Layout({children}){return <html lang="en"><body><header><a className="brand" href="/">fenn<span>.</span></a><a href="/admin">Owner dashboard</a></header><main>{children}</main></body></html>}
