import type Database from "better-sqlite3";
import type { Source } from "../../creator-gallery.js";
import { sites } from "../../subscription.js";

export type SourceCheck = Pick<Source,"provider"|"tag"> & {
  checked: number;
  elapsed: number;
  result: {state:"ok"} | {state:"temporary"|"confirmed"; reason:string};
};

type Issue = Pick<Source,"provider"|"tag"> & {
  id:string; site:string; reason:string; failures:number;
  checked:number; elapsed:number; success:number|null; state:"confirmed"|"temporary";
};
type SiteStats = {site:string; started:number; updated:number; attempts:number; successes:number};

export function recordChecks(db:Database.Database,id:string,checks:SourceCheck[],rechecking=false) {
  const save=db.prepare(`INSERT INTO creator_source_health
    (creator_id,provider,tag,failures,state,reason,checked,elapsed,success,site)
    VALUES (@id,@provider,@tag,@failed,@state,@reason,@checked,@elapsed,@success,@site)
    ON CONFLICT(creator_id,provider,tag) DO UPDATE SET
      failures=CASE WHEN @failed THEN failures+1 ELSE 0 END,
      state=excluded.state,reason=excluded.reason,checked=excluded.checked,elapsed=excluded.elapsed,
      success=coalesce(excluded.success,success),site=excluded.site
    WHERE state IS NOT 'disabled' AND coalesce(checked,0)<=excluded.checked`);
  const stats=db.prepare(`INSERT INTO creator_site_checks VALUES (@site,@checked,@checked,1,@ok)
    ON CONFLICT(site) DO UPDATE SET
      started=CASE WHEN updated<@cutoff THEN @checked ELSE started END,
      attempts=CASE WHEN updated<@cutoff THEN 1 ELSE attempts+1 END,
      successes=CASE WHEN updated<@cutoff THEN @ok ELSE successes+@ok END,
      updated=max(updated,@checked)`);
  const pending=db.prepare(`SELECT 1 FROM creator_source_health WHERE creator_id=? AND provider=? AND tag=?
    AND (state='temporary' OR state IS NULL)`);
  for(const {provider,tag,checked,elapsed,result} of checks) {
    if(rechecking && !pending.get(id,provider,tag)) continue;
    const site=provider==="gallery" && URL.canParse(tag) ? new URL(tag).hostname : sites[provider];
    const ok=result.state==="ok";
    if(save.run({id,provider,tag,checked,elapsed,site,failed:Number(!ok),state:result.state,
      reason:ok?null:result.reason,success:ok?checked:null}).changes) {
      // A quiet half hour starts a fresh observation window.
      stats.run({site,checked,ok:Number(ok),cutoff:checked-30*60_000});
    }
  }
}

export function sourceDiagnostics(db:Database.Database) {
  const rows=db.prepare(`SELECT creator_id id,provider,tag,site,state,reason,checked,elapsed,success,failures
    FROM creator_source_health WHERE state IN ('confirmed','temporary') ORDER BY checked DESC`).all() as Issue[];
  const legacy=db.prepare(`SELECT creator_id id,provider,tag,failures FROM creator_source_health
    WHERE state IS NULL AND failures>0 ORDER BY provider,creator_id,tag`).all() as Pick<Issue,"id"|"provider"|"tag"|"failures">[];
  const stats=db.prepare("SELECT * FROM creator_site_checks").all() as SiteStats[];
  const groups=new Map<string,SiteStats & {items:Issue[]}>();
  const failures:Issue[]=[];
  for(const row of rows) {
    if(row.state==="confirmed") {failures.push(row);continue;}
    const group=groups.get(row.site);
    if(group) group.items.push(row);
    else groups.set(row.site,{...stats.find(s=>s.site===row.site)!,items:[row]});
  }
  return {failures,legacy,diagnostics:[...groups.values()],updated:Date.now()};
}
