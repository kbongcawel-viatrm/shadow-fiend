<a href="#banner"><img width="100%" alt="Cloudflare Workers AI Banner" src="https://github.com/user-attachments/assets/6a4fc461-4399-415e-83eb-cd74384623dd" /></a>

<a href=#tags>
  

[![shadow fiend](https://img.shields.io/badge/github-shadow--fiend-181717?style=flat-square&logo=github)](https://github.com/kbongcawel/shadow-fiend)
![cloudflare-worker](https://img.shields.io/badge/cloudflare--url-shadow--fiend.home--security.uk-ffffff?style=flat-square&logo=cloudflare&logoColor=F38020)

> Production debug HTTP handlers have been removed. Use authenticated internal tooling and Cloudflare telemetry; do not restore public O2/VPC proxy endpoints.
[![Last Deployment](https://img.shields.io/github/actions/workflow/status/kbongcawel-viatrm/shadow-fiend/deploy.yml?branch=main&label=last%20deployment&logo=githubactions&logoColor=white&style=flat-square)](https://github.com/kbongcawel-viatrm/shadow-fiend/actions/workflows/deploy.yml)

</a>

<p align="left"><b>Developed with:</b>   <br />
  <a href="#cf"><img width="170" alt="Cloudflare" src="./background-3-badge-card.png" /></a>
  &nbsp;&nbsp;
  <a href="#devinai"><img width="105" alt="Devin" src="https://cdn.jsdelivr.net/npm/@lobehub/icons-static-png@latest/dark/devin.png" /></a> 
</p>

<a href=#author>
<h1>
  ୧(๑•̀ᗝ•́)૭ Exclusive domain visitors only.
</h1>
</a>
<a href=#tags>

![tinker](https://img.shields.io/badge/tinker-fcb103)
![author](https://img.shields.io/badge/role-author-267326)
![developer](https://img.shields.io/badge/works_as-developer-ffffff)

</a>

> [!WARNING]
>
> <a href="#author"><img width="99" height="99" alt="tinker" src="./dev.png" /></a>
>
> *"This domain is protected. Persist and you will be banned". -Tinker*



<a href=#body>
<h1>
 ヾ(•ω•`)o☁️ Cloudflare Worker
</h1>

<a href=#tags>
  

![shadow-fiend](https://img.shields.io/badge/shadow--fiend-821437)
![cloudflare_worker](https://img.shields.io/badge/role-worker-F38020)
![agentic_firewall](https://img.shields.io/badge/works_as-honeypot--blocklist--agentic--attack--detection-FFFFFF)

</a>

> [!WARNING]
>
> <a href="#worker">
> <img width="100" height="77" alt="invoker" src="https://media-blog.exitlag.com/dota_2_shadow_fiend_best_build_scaled_c9dc82eef7.png" />
>
> </a>
>
> *"Your soul is mine!" — Shadow Fiend*

<h4>
  Service Binding
</h4>
<table>
  <tr>
    <td align="center">
      <a href="#worker"><img width="25" height="18" alt="Cloudflare Workers" src="https://assets.streamlinehq.com/image/private/w_300,h_300,ar_1/f_auto/v1/icons/1/cloudflare-workers-icon-jsii6pml8tdp4sy8kgarwe.png/cloudflare-workers-icon-gfyr5fw7aqcwsa1on45oem.png" /></a>
    </td>
    <td><b>SHADOW-FIEND</b></td>
  </tr>
  <tr>
    <td align="center">
      <a href="#worker"><img width="25" height="18" alt="Cloudflare Workers" src="https://assets.streamlinehq.com/image/private/w_300,h_300,ar_1/f_auto/v1/icons/1/cloudflare-workers-icon-jsii6pml8tdp4sy8kgarwe.png/cloudflare-workers-icon-gfyr5fw7aqcwsa1on45oem.png" /></a>
    </td>
    <td><b>INVOKER</b></td>
  </tr>
  <tr>
   <tr>
    <td align="center">
      <a href="#worker"><img width="25" height="18" alt="Cloudflare Workers" src="https://assets.streamlinehq.com/image/private/w_300,h_300,ar_1/f_auto/v1/icons/1/cloudflare-workers-icon-jsii6pml8tdp4sy8kgarwe.png/cloudflare-workers-icon-gfyr5fw7aqcwsa1on45oem.png" /></a>
    </td>
    <td><b>BLOCKLIST</b></td>
  </tr>
  <tr>  
    <td align="center">🌍</td>
    <td><a href="https://shadow-fiend.home-security.uk"> shadow-fiend.home-security.uk</a></td>
  </tr>
</table>
</a>

<a href=#body>
<h1>
⚙️ (•̀ᴗ•́)و Technology Stack
</h1>
</a>

<a href=#tags>
<h4><p align="left">This app runs on: </p></h4>
</a>

<a href=#tags>
  
![Python](https://img.shields.io/badge/python-FFD43B?style=flat-square&logo=python&logoColor=3776AB)
![Pyodide](https://img.shields.io/badge/pyodide-00ADD8?style=flat-square&logo=pyodide&logoColor=white)
![GitHub](https://img.shields.io/badge/github-181717?style=flat-square&logo=github&logoColor=white)
![Cloudflare](https://img.shields.io/badge/cloudflare-F38020?style=flat-square&logo=cloudflare&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/cloudflare_workers-F38020?style=flat-square&logo=cloudflareworkers&logoColor=white)
![Cloudflare Pages](https://img.shields.io/badge/cloudflare_pages-F38020?style=flat-square&logo=cloudflarepages&logoColor=white)

</a>

<a href=#skills>
  
![Skills](https://github-readme-insight-terminal-asci.vercel.app/svg/skills?i=python,typescript,github,cloudflare,cloudflareworkers,cloudflarepages&theme=mac&perline=6&scale=0.75)

</a>

## Runtime security and deployment notes

- The Worker is deployed only on its custom domains; `workers_dev` and Preview URLs remain disabled.
- The `shadow-fiend` custom domains are `home-security.uk`, `www.home-security.uk`, and `shadow-fiend.home-security.uk`.
- The worker has no separate zone Worker Routes; the three hostnames are attached as Cloudflare Worker Domains.
- Production debug HTTP handlers (O2 SQL/API proxy, VPC fetch/ingest, request-header echo, and manual self-ban) are intentionally absent.
- O2 application telemetry and hourly aggregation are disabled; Cloudflare platform observability remains enabled with query-string redaction.
- O2 application telemetry and hourly aggregation have been removed from the Worker runtime for now.
- Query-string redaction is enabled for platform observability logs.
