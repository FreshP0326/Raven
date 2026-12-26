function reference(key:string) {
  const [provider,id,page] = key.split(":");
  if (/^\d+$/.test(id)) {
    if (provider==="gelbooru") return {label:"Gelbooru "+id,url:"https://gelbooru.com/index.php?page=post&s=view&id="+id};
    if (provider==="danbooru") return {label:"Danbooru "+id,url:"https://danbooru.donmai.us/posts/"+id};
    if (provider==="pixiv") return {label:"Pixiv "+id+(page?" · "+page:""),url:"https://www.pixiv.net/artworks/"+id};
  }
  return {label:"gallery-dl · "+id?.slice(0,8)};
}

export function ArtworkSources({keys}:{keys?:string[]}) {
  if (!keys || keys.length<2) return null;
  return <details>
    <summary>{keys.length} 条来源记录 · 共用一份原件</summary>
    {keys.map(key=>{
      const {label,url}=reference(key);
      return <div key={key}>{url ? <a href={url} target="_blank" rel="noreferrer">{label} ↗</a> : label}</div>;
    })}
  </details>;
}
