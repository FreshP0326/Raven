import { useState } from "react";
import { ArrowUp, ArrowDown } from "lucide-react";
import { PRIMARY_SYNC_PROVIDERS, sites, type Provider, type Subscription } from "../../server/subscription";
import { ToggleSwitch } from "./ToggleSwitch";
import "./subscriptions.css";

type Props = {
  initial: Subscription;
  busy: boolean;
  onSave: (value: Subscription) => void;
  onReset?: () => void;
  onChange?: (value: Subscription) => void;
  hideActions?: boolean;
};

export function SubscriptionPolicy({initial,busy,onSave,onReset,onChange,hideActions}: Props) {
  const [policy,setPolicy] = useState(initial);
  function update(next: Subscription) { setPolicy(next); onChange?.(next); }
  const {order,mode,review} = policy;
  const all = mode==="all";
  const visibleProviders: Provider[] = order.includes("gallery") ? [...PRIMARY_SYNC_PROVIDERS, "gallery"] : [...PRIMARY_SYNC_PROVIDERS];
  const providers = [...order,...visibleProviders.filter(key=>!order.includes(key))];
  function move(index:number, offset:number) {
    const next = [...order];
    next.splice(index+offset,0,...next.splice(index,1));
    update({...policy,order:next});
  }
  return <fieldset disabled={busy} className="subscription-policy">
    <label>下载策略<select value={mode} onChange={e=>update({...policy,mode:e.target.value==="all"?"all":"priority"})}>
      <option value="priority">按优先级</option><option value="all">全部同步</option>
    </select></label>
    <p>{all ? "检查所有选中且已绑定的来源，合并同图版本。" : "只从勾选的站点下载。首选站不可用时才检查下一站，无新作时结束。"}</p>
    {providers.map((key,index)=>{
      const enabled = order.includes(key);
      return <div key={key}>
        <ToggleSwitch
          compact
          checked={enabled}
          disabled={busy}
          label={sites[key]}
          onChange={()=>update({...policy,
            order:enabled ? order.filter(k=>k!==key) : [...order,key]})}
        />
        {!enabled && <small>仅保存资料</small>}
        {!all && enabled && <>
          <small>{index===0 ? "首选" : "备选"}</small>
      <button type="button" aria-label={"上移 "+sites[key]} disabled={!index} onClick={()=>move(index,-1)}><ArrowUp size={14}/></button>
          <button type="button" aria-label={"下移 "+sites[key]} disabled={index===order.length-1} onClick={()=>move(index,1)}><ArrowDown size={14}/></button>
        </>}
      </div>;
    })}
    <label>新作品<select value={review?"review":"auto"} onChange={e=>update({...policy,review:e.target.value==="review"})}>
      <option value="auto">自动入库</option><option value="review">先审核再入库</option>
    </select></label>
    {!hideActions && <div>
      <button type="button" className="profile-primary" disabled={!order.length} onClick={()=>onSave(policy)}>保存偏好</button>
      {onReset && <button type="button" onClick={onReset}>恢复全局设置</button>}
      {!order.length && <small>至少选择一个来源</small>}
    </div>}
  </fieldset>;
}
