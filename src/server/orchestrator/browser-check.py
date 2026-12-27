"""Read-only local web checks. All browser requests are fulfilled in memory."""
import hashlib
import json
import mimetypes
import os
import re
import sys
import tempfile
from decimal import Decimal
from pathlib import Path
from urllib.parse import unquote, urlsplit, quote
from playwright.sync_api import sync_playwright

ORIGIN = "http://triad.invalid/"
TYPES = {".js":"text/javascript", ".mjs":"text/javascript", ".css":"text/css", ".html":"text/html", ".svg":"image/svg+xml"}

def launch(pw):
    try:
        return pw.chromium.launch(headless=True)
    except Exception:
        cache = Path(os.environ.get("LOCALAPPDATA", "")) / "ms-playwright"
        shells = sorted(cache.glob("chromium_headless_shell-*/chrome-headless-shell-win64/chrome-headless-shell.exe"))
        if not shells:
            raise
        return pw.chromium.launch(headless=True, executable_path=str(shells[-1]))

def probe(browser):
    page = browser.new_page(has_touch=True, accept_downloads=True)
    page.set_default_timeout(3500)
    page.route("**/*",lambda r:r.fulfill(content_type="text/html",body='<button onclick="this.innerText=1">tap</button><a download="ok.txt" href="data:text/plain,triad">get</a>'))
    page.goto(ORIGIN)
    page.locator("button").tap()
    with page.expect_download() as download:
        page.locator("a").click()
    with tempfile.TemporaryDirectory() as tmp:
        target=Path(tmp)/"ok.txt"
        download.value.save_as(target)
        if page.locator("button").inner_text()!="1" or target.read_text()!="triad":
            raise RuntimeError("触控或下载回执无效")
    page.close()
    return {"status":"passed","engine":"Chromium","touch":True,"download":True}

def add_control(page, name, minus=False):
    label = re.escape(name)
    action = r"(?:减少|减去|移除|减|−|-)" if minus else r"(?:加入购物车|加入|增加|添加|加购|加|点单|\+|＋)"
    amount = r"(?:[一1]\s*[杯份件个张瓶盒]?)?"
    divider = r"[\s·：:，,、]*"
    price = r"(?:[¥￥]?\s*\d+(?:\.\d+)?\s*元?)?"
    # Match the full product name: a button for 柠茶 must not serve +茶.
    direct = action+divider+amount+divider+label+divider+price
    reverse = label+divider+price+divider+action+amount
    button = page.get_by_role("button",name=re.compile(r"^(?:"+direct+"|"+reverse+r")$"))
    matches=button.count()
    if matches==1:
        return button
    if matches>1:
        return None
    # Plain +/- steppers often name the product in a nearby heading.
    item = page.get_by_text(name, exact=True)
    if item.count()!=1:
        return None
    group = item
    for _ in range(4):
        group = group.locator("..")
        if not group.count() or group.evaluate("el=>el===document.body || el===document.documentElement"):
            break
        control = group.get_by_role("button", name=re.compile(r"^"+action+amount+r"$"))
        if control.count():
            return control if control.count()==1 else None
    return None

CART_CONTROLS = {
    "clear": ("清空", r"^(?:一键)?清空\s*(?:当前)?(?:购物车|订单|本单|全部)?$"),
    "undo": ("撤销", r"^(?:撤销(?:清空(?:购物车|订单)?|上一步|上次清空|刚才的清空)?|撤回清空|恢复(?:购物车|订单))$"),
}

def cart_button(page, step):
    action=step["action"]
    if action in CART_CONTROLS:
        label, pattern=CART_CONTROLS[action]
        button=page.get_by_role("button",name=re.compile(pattern))
    else:
        label=step["name"]
        button=add_control(page,label,action=="minus")
    if button is None or button.count()!=1:
        raise ValueError("未定位到唯一的按钮 · "+label)
    if not button.is_enabled():
        raise ValueError("按钮已禁用 · "+label)
    if button.evaluate("""el => !!el.closest('a[href],[formaction]') ||
        (el.form && ['submit','reset','image'].includes(el.type))"""):
        raise ValueError("不能把跳转或表单提交作为购物车操作 · "+label)
    return button

def read_amount(page, target):
    return amount_in_text(page.locator("body").inner_text(),target)

def amount_in_text(text,target):
    # Cashier and customer refer to the same outstanding amount. Never accept
    # money tendered (实收) or change, and still require exactly one reading.
    due=r"(?:最终|本单|实际)?(?:应付|应收)(?:金额|总额|合计)?"
    labels = {"应付":due,"应付金额":due,
              "原价":r"(?:商品)?原价(?:合计|总额|小计)?","原价合计":r"原价(?:合计)?",
              "优惠":r"(?:满减|已享|本单)?优惠(?:金额|合计)?","优惠金额":r"(?:满减)?优惠(?:金额)?"}
    label = labels.get(target,re.escape(target))
    # A short, parenthesised condition such as 优惠（满39减6） labels the
    # value; its threshold and rate must never become the measured amount.
    annotation=r"(?:[ \t]*[（(][^()\n（）]{1,36}[）)])?"
    pattern = r"(?:^|\n)\s*"+label+annotation+r"\s*[:：]?\s*([-−]?)\s*([¥￥]?)\s*(\d+(?:\.\d+)?)(?:\s*(元|分))?(?=\s|$)"
    values = re.findall(pattern,text)
    if len(values)!=1:
        raise ValueError("无法唯一读取金额 · "+target)
    sign, currency, number, unit = values[0]
    if (not currency and not unit) or (currency and unit=="分"):
        raise ValueError("金额单位不明确 · "+target)
    return ("-" if sign else "")+number+(unit or "元")

def amount_value(value):
    return Decimal(value[:-1])

def record_action(page,step,item,label,restore):
    action=step["action"]
    document=page.url.split("#",1)[0]
    before=read_amount(page,label)
    if action=="clear" and amount_value(before)<=0:
        raise ValueError("清空前没有可核实的非零订单金额")
    if action=="undo" and (restore is None or amount_value(before)!=0 or restore[-1]!=before[-1]):
        raise ValueError("撤销前缺少同单位的清空回执")
    if action=="reload":
        page.reload(wait_until="load")
    else:
        cart_button(page,step).tap()
    if item.get("blocked"):
        raise ValueError(item["blocked"])
    expected="0"+before[-1] if action=="clear" else restore if action=="undo" else None
    # Give asynchronous renderers a short, bounded settling period. The final
    # state alone cannot prove that either half of clear → undo actually ran.
    for pause in (80,120,200,250):
        page.wait_for_timeout(pause)
        if page.url.split("#",1)[0]!=document:
            raise ValueError("购物车操作意外切换页面")
        after=read_amount(page,label)
        if before[-1]!=after[-1]:
            raise ValueError("操作前后金额单位不一致")
        if action=="reload" or (expected is not None and amount_value(after)==amount_value(expected)):
            break
        if expected is None and amount_value(before)!=amount_value(after):
            break
    item["transitions"].append({"action":action,"before":before,"after":after})
    if item.get("blocked"):
        raise ValueError(item["blocked"])
    if expected is not None and amount_value(after)!=amount_value(expected):
        item.update(status="failed",action=action,actual=after,expected=expected,
                    reason=CART_CONTROLS[action][0]+"后"+label+"应为 "+expected+"，实测 "+after)
    elif action in ("plus","minus") and amount_value(before)==amount_value(after):
        raise ValueError("商品操作后金额未变化 · "+step["name"])
    return before if action=="clear" else None

def replay_scenario(open_page, scenario, screens, errors):
    item = {"index":scenario["index"], "status":"pending","steps":scenario.get("steps",[])}
    page=None
    start_errors=len(errors)
    def snapshot(label):
        if screens and page:
            file=Path(screens)/("case-"+str(scenario["index"]+1)+"-"+label+".png")
            page.screenshot(path=str(file),animations="disabled",full_page=True)
            item[label]=str(file)
    try:
        page=open_page(390)
        page.set_default_timeout(1800)
        if "quote" in scenario:
            quote_spec=scenario["quote"]
            if quote_spec["field"] not in ("subtotal","discount","total"):
                raise ValueError("无法识别的计价字段")
            value=page.evaluate("""({args,field}) => {
                const n=globalThis.quote(...args)?.[field];
                if(!Number.isSafeInteger(n)) throw Error("计价结果并非整数分");
                return n;
            }""",quote_spec)
            if len(errors)>start_errors:
                raise ValueError(errors[start_errors])
            item.update(status="observed",actual=str(value)+"分",quote=quote_spec)
            return item
        def dismiss(dialog):
            item["blocked"]="交互要求额外确认，未替用户操作"
            dialog.dismiss()
        page.on("dialog",dismiss)
        page.on("popup",lambda popup:item.update(blocked="购物车操作意外打开新窗口"))
        page.on("download",lambda download:item.update(blocked="购物车操作意外触发下载"))
        snapshot("before")
        item["transitions"]=[]
        target=scenario["target"]
        # A valid discount can remain zero while adding items. Use a price
        # total for transitions and still read the requested field at the end.
        label=target
        if target in ("优惠","优惠金额"):
            try:
                read_amount(page,"原价")
                label="原价"
            except ValueError:
                label="应付"
        item["amountLabel"]=label
        restore=None
        for step in scenario["steps"]:
            if step["action"] not in ("plus","minus","clear","undo","reload"):
                raise ValueError("未知交互操作")
            for _ in range(step["times"] if step["action"] in ("plus","minus") else 1):
                restore=record_action(page,step,item,label,restore)
                if step["action"]=="clear":
                    snapshot("cleared")
                if item["status"]=="failed":
                    snapshot("after")
                    return item
        page.wait_for_timeout(160)
        snapshot("after")
        if item.get("blocked"):
            raise ValueError(item["blocked"])
        value=read_amount(page,target)
        if len(errors)>start_errors:
            raise ValueError(errors[start_errors])
        item.update(status="observed",actual=value)
    except Exception as error:
        item["reason"]=str(error)[:180]
        if page and screens and "after" not in item:
            try:
                snapshot("after")
            except Exception:
                pass
    finally:
        if page:
            page.context.close()
    return item

def check_order(spec, page, mobile, open_page, results, findings, pending):
    order = spec["order"]
    name = order["name"]
    results["testedProduct"] = name
    step={"action":"plus","name":name}
    button = cart_button(page,step)
    button.focus()
    page.keyboard.press("Enter")
    # Compare the rendered amount against the price in the user's request.
    # Ignore static price tags already present after the first keypress.
    amount = order["cents"]*2/100
    digits = re.escape(f"{amount:.2f}".rstrip("0").rstrip("."))
    decimals = r"(?:\.0{1,2})?" if amount.is_integer() else "0?"
    price = re.compile(r"(?:[¥￥]\s*|(?<![\d.])(?=[\d.]+\s*元))"+digits+decimals+r"(?![\d.])")
    before = page.locator("body").inner_text()
    focus_lost = page.evaluate("document.activeElement === document.body")
    page.keyboard.press("Enter")
    page.wait_for_timeout(160)
    after = page.locator("body").inner_text()
    results["focus"] = page.evaluate("document.activeElement.tagName")
    results["keyboard"] = len(price.findall(after)) > len(price.findall(before))
    if not results["keyboard"]:
        if before == after and focus_lost:
            findings.append(name+"按钮第一次按 Enter 后丢失焦点，第二次按键未更新订单")
        else:
            pending.append(f"连续两次 Enter 未能确认 {name} 两份小计 {amount:g} 元，请核对折扣或计价展示")
    if order.get("persistence"):
        denied = open_page(390,True)
        try:
            add = cart_button(denied,step)
        except ValueError as error:
            pending.append("存储故障场景 · "+str(error))
        else:
            add.tap()
            denied.wait_for_timeout(160)
            text = denied.locator("body").inner_text()
            results["storageWarning"] = bool(re.search(
                r"未能保存|保存失败|无法保存|存储不可用|保存异常|不能保存|保存不可用|未保存|未能存储|无法存储|仅本次|刷新.{0,8}(?:丢失|清空|重置)|不能持久|存储.{0,6}(受限|禁用|失败)",text))
            if not results["storageWarning"]:
                findings.append("拒绝本地存储后添加"+name+"，未显示保存失败提醒")
    cart_button(mobile,step).tap()

def check_download(spec,page,button,results,findings,pending):
    # Capture the UI before clicking because exporting may advance the order.
    displayed=page.locator("body").inner_text() if spec.get("downloadTotals") else ""
    filenames=[]
    for i in range(2 if spec.get("uniqueDownloads") else 1):
        if not button.is_enabled():
            pending.append("无法复核连续导出，下载入口已禁用")
            return
        with page.expect_download(timeout=4000) as dl:
            button.tap()
        download=dl.value
        filenames.append(download.suggested_filename.casefold())
        target=download.path()
        size=target.stat().st_size
        if not i:
            results["downloadBytes"]=size
        if not size:
            findings.append("下载内容为空")
            return
        if not spec.get("textDownload"):
            continue
        if size>2*1024*1024:
            pending.append("导出文件过大，未检查文本内容")
            return
        try:
            text=target.read_bytes().decode("utf-8-sig")
        except UnicodeDecodeError:
            results["utf8"]=False
            findings.append("下载文件不是有效的 UTF-8 文本")
            return
        if not text.strip() or "\0" in text:
            findings.append("导出的文本内容为空或含二进制数据")
            return
        results["utf8"]=True
        if displayed:
            for label in ("原价","优惠","应付"):
                try:
                    page_amount=amount_in_text(displayed,label)
                    ticket_amount=amount_in_text(text,label)
                except ValueError:
                    pending.append("页面或小票无法唯一读取"+label)
                    return
                def cents(v):
                    amount=amount_value(v)*(100 if v[-1]=="元" else 1)
                    return abs(amount) if label=="优惠" else amount
                if cents(page_amount)!=cents(ticket_amount):
                    results["ticketTotals"]=False
                    findings.append(label+"不一致，页面 "+page_amount+"，小票 "+ticket_amount)
                    return
            results["ticketTotals"]=True
    if len(filenames)>1:
        results["uniqueDownloads"]=len(set(filenames))==len(filenames)
        if not results["uniqueDownloads"]:
            findings.append("连续两次导出生成的文件名相同")

def measure_primary(page,button,spec,results,findings,pending):
    page.evaluate("window.scrollTo({top:0,left:0,behavior:'instant'})")
    page.wait_for_timeout(220)
    bounds=button.evaluate("""el=>{
        const r=el.getBoundingClientRect(), inset=3;
        const seen=[[r.x+r.width/2,r.top+inset],[r.x+r.width/2,r.bottom-inset],
          [r.x+r.width/2,r.y+r.height/2]].every(([x,y])=>el.contains(document.elementFromPoint(x,y)));
        return {width:innerWidth,height:innerHeight,top:Math.floor(r.top),bottom:Math.ceil(r.bottom),
          visible:seen && r.top>=0 && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight &&
            r.height>0 && r.width>0 && getComputedStyle(el).opacity!=="0"};
    }""")
    results["mobileAction"]={**bounds,"items":spec.get("mobileSample") or []}
    if spec.get("screens"):
        page.screenshot(path=str(Path(spec["screens"])/"mobile-order.png"),animations="disabled")
    if not bounds["visible"] and spec.get("requireVisibleDownload"):
        findings.append("手机首屏导出按钮未完整可见，视口高度 "+str(bounds["height"])+
                        "px，按钮下沿 "+str(bounds["bottom"])+"px。保留明细和触控尺寸，减少冗余留白。")

# Geometry only; never include label text, form values, URLs or DOM identifiers.
# Measure intersections in CSS pixels, not the intrinsic size of the source asset.
VISUAL_GEOMETRY = r"""() => {
    const viewport={width:innerWidth,height:innerHeight};
    const graphics={count:0,largeCount:0,byType:{svg:0,img:0,canvas:0},largest:[]};
    const controls={count:0,under44:0,under24:0,covered:0,smallest:[]};
    const artwork=[],cropped=[];
    const clippedText={count:0,samples:[]};
    const styles=new WeakMap();
    function style(el){
        if(!styles.has(el))styles.set(el,getComputedStyle(el));
        return styles.get(el);
    }
    function box(el) {
        const r=el.getBoundingClientRect();
        let x=Math.max(0,r.left),y=Math.max(0,r.top);
        let right=Math.min(innerWidth,r.right),bottom=Math.min(innerHeight,r.bottom);
        if(right<=x || bottom<=y || !el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))return;
        for(let p=el.parentElement;p && p!==document.body;p=p.parentElement){
            const css=style(p);
            if(css.overflowX==='visible' && css.overflowY==='visible')continue;
            const rect=p.getBoundingClientRect();
            if(css.overflowX!=='visible'){
                x=Math.max(x,rect.left+p.clientLeft);
                right=Math.min(right,rect.left+p.clientLeft+p.clientWidth);
            }
            if(css.overflowY!=='visible'){
                y=Math.max(y,rect.top+p.clientTop);
                bottom=Math.min(bottom,rect.top+p.clientTop+p.clientHeight);
            }
            if(right<=x || bottom<=y)return;
        }
        if(right-x<1 || bottom-y<1)return;
        return {type:el.localName,x:Math.floor(r.left),y:Math.floor(r.top),
            width:Math.floor(r.width),height:Math.floor(r.height),
            visibleWidth:Math.floor(right-x),visibleHeight:Math.floor(bottom-y)};
    }
    const area=r=>r.visibleWidth*r.visibleHeight;
    const size=r=>Math.min(r.width,r.height);
    // Keep evidence bounded on long documents and omit nested SVGs inside a graphic.
    const nodes=document.body?.querySelectorAll('*') || [];
    const limit=Math.min(nodes.length,5000);
    for(let i=0;i<limit;i++){
        const el=nodes[i],type=el.localName;
        if(el.ownerSVGElement)continue;
        if(Object.hasOwn(graphics.byType,type) && (type!=='img'||el.naturalWidth>0)){
            const b=box(el);
            if(b){
                graphics.count++;
                if(type==='img' && cropped.length<5 && el.naturalHeight && style(el).objectFit==='cover'){
                    const ratio=(el.naturalWidth/el.naturalHeight)/(b.width/b.height);
                    const loss=1-Math.min(ratio,1/ratio);
                    if(loss>0.18)cropped.push({x:b.x,y:b.y,width:b.width,height:b.height,lossPercent:Math.round(100*loss)});
                }
                graphics.byType[type]++;
                if(b.visibleWidth>=64 && b.visibleHeight>=64)graphics.largeCount++;
                graphics.largest.push(b);
                if(type==='img' && artwork.length<8 && el.complete &&
                   el.currentSrc.startsWith('data:image/svg+xml;base64,')) {
                    artwork.push({src:el.currentSrc,width:b.width,height:b.height});
                }
            }
        }
        if(el.matches('button,a[href],input,select,textarea,summary,[role="button"],[role="switch"],[role="checkbox"],[role="tab"],[role="link"]')){
            const b=box(el);
            if(b){
                controls.count++;
                if(!el.matches(':disabled,[aria-disabled="true"]')) {
                    const r=el.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
                    if(x>=0 && y>=0 && x<innerWidth && y<innerHeight &&
                       !el.contains(document.elementFromPoint(x,y)))controls.covered++;
                }
                if(size(b)<44)controls.under44++;
                if(size(b)<24)controls.under24++;
                controls.smallest.push(b);
            }
        }
        if(el.isContentEditable || el.matches('input,select,textarea,option,script,style,svg'))continue;
        const css=style(el);
        if(!((['hidden','clip'].includes(css.overflowX) && el.scrollWidth>el.clientWidth+1) ||
             (['hidden','clip'].includes(css.overflowY) && el.scrollHeight>el.clientHeight+1)))continue;
        if(!Array.from(el.childNodes).some(n=>n.nodeType===Node.TEXT_NODE && /\S/.test(n.nodeValue)))continue;
        const b=box(el);
        if(b){
            clippedText.count++;
            if(clippedText.samples.length<3)clippedText.samples.push(b);
        }
    }
    graphics.largest=graphics.largest.sort((a,b)=>area(b)-area(a)).slice(0,4);
    controls.smallest=controls.smallest.sort((a,b)=>size(a)-size(b)).slice(0,3);
    return {metrics:{viewport,graphics,controls,clippedText,cropped,truncated:nodes.length>limit},artwork};
}"""

def visual_metrics(page):
    # Keep raw sources out of all reports, console output and filesystem records.
    # Use a handle so that at most one data URI crosses the browser boundary at once.
    evidence=page.evaluate_handle(VISUAL_GEOMETRY)
    try:
        metrics=evidence.evaluate("e=>e.metrics")
        artwork=metrics["artwork"]=[]
        for i in range(min(8,evidence.evaluate("e=>e.artwork.length"))):
            image=evidence.evaluate("(e,i)=>e.artwork[i]",i)
            digest=hashlib.sha256(image.pop("src").encode("utf-8")).hexdigest()
            artwork.append({"digest":digest,"width":image["width"],"height":image["height"]})
        return metrics
    finally:
        evidence.dispose()

def measure_flow(page, names):
    """Only compare the requested sequence. No selectors or answers from a draft."""
    geom="""el=>{
        const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
        const visible=r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight &&
          el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && el.contains(document.elementFromPoint(x,y));
        return {x:Math.round(x),y:Math.round(y),w:Math.floor(r.width),h:Math.floor(r.height),visible};
    }"""
    import math
    buttons=[]
    copies=[]
    for name in names:
        b=add_control(page,name)
        if b is None:
            return None
        buttons.append(b.evaluate(geom))
        copies.append(page.get_by_text(name,exact=True).evaluate_all("""els=>els.filter(el=>{
            const r=el.getBoundingClientRect();
            if(r.width<1 || r.height<1 || r.top<0 || r.bottom>innerHeight || r.left<0 || r.right>innerWidth ||
               !el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))return false;
            const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
            return hit && (el.contains(hit)||hit.contains(el));
        }).length"""))
    result={"taps":len(buttons),"visible":sum(b["visible"] for b in buttons),"labels":copies,
            "smallest":min(min(b["w"],b["h"]) for b in buttons),
            "pathPx":sum(round(math.hypot(a["x"]-b["x"],a["y"]-b["y"])) for a,b in zip(buttons,buttons[1:]))}
    clear=page.get_by_role("button",name=re.compile(CART_CONTROLS["clear"][1]))
    export=page.get_by_role("button",name=re.compile("下载|导出|download|export",re.I))
    if clear.count()==1 and export.count()==1:
        a,b=clear.evaluate(geom),export.evaluate(geom)
        dx=max(0,abs(a["x"]-b["x"])-(a["w"]+b["w"])/2)
        dy=max(0,abs(a["y"]-b["y"])-(a["h"]+b["h"])/2)
        # An enabled destructive control directly below the last add button is
        # easy to tap by mistake. Report geometry, not an inferred error rate.
        last=buttons[-1]
        dx_add=abs(last["x"]-a["x"])
        space=a["y"]-last["y"]-(last["h"]+a["h"])/2
        aligned=bool(a["visible"] and last["visible"] and a["y"]>last["y"] and
                     dx_add<a["w"]/2+6 and space<max(64,last["h"]*1.5))
        result.update(clearVisible=a["visible"],exportVisible=b["visible"],gapPx=round(math.hypot(dx,dy)),
                      clearBelowAdd=aligned,clearOffsetPx=dx_add)
    return result

def capture_layout(spec, desktop, mobile, results, mobile_state):
    # Do not include time-dependent geometry in the existing packaging equality check.
    if spec.get("compare") or "visualLayout" in results:
        return
    layout=results["visualLayout"]={}
    desktop_state="order" if "keyboard" in results else "initial"
    for key,page,state in [("desktop",desktop,desktop_state),("mobile",mobile,mobile_state)]:
        metrics=layout[key]={"state":state,"viewport":page.viewport_size,"artwork":[]}
        try:
            page.evaluate("window.scrollTo({top:0,left:0,behavior:'instant'})")
            page.wait_for_timeout(100)
            if spec.get("screens"):
                path=Path(spec["screens"])/(key+"-viewport.png")
                page.screenshot(path=str(path),animations="disabled",full_page=False,timeout=1700,
                    style="""input:not([type=button]):not([type=submit]):not([type=reset]),
                    textarea,select,[contenteditable],[contenteditable] * {
                      -webkit-text-fill-color:transparent!important;color:transparent!important;
                      text-shadow:none!important;caret-color:transparent!important;
                    }""")
        except Exception:
            metrics["screenshotUnavailable"]=True
        try:
            metrics.update(visual_metrics(page))
            names=spec.get("mobileSample")
            if names and spec.get("order") and state!="initial":
                try:
                    metrics["flow"]=measure_flow(page,names[:3])
                except Exception:
                    metrics["flow"]=None
        except Exception:
            # Advisory measurements cannot turn an otherwise good build into a failed one.
            metrics["unavailable"]=True

def width_scan(page):
    # Advisory geometry on an independent, empty page. No text, selectors or
    # form values leave the page; keep the interactive receipts undisturbed.
    return page.evaluate("""() => {
        let topCut=0;
        const nodes=document.body?.querySelectorAll('*')||[];
        for(let i=0;i<Math.min(nodes.length,5000);i++){
            const e=nodes[i];
            if(e.ownerSVGElement || e.matches('style,script,template,[aria-hidden=true]') ||
               !Array.from(e.childNodes).some(n=>n.nodeType===Node.TEXT_NODE && n.nodeValue.trim()))continue;
            const r=e.getBoundingClientRect();
            if(r.top < -1 && r.bottom>2 && r.right>0 && r.left<innerWidth &&
               e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))topCut++;
        }
        return {width:innerWidth,topCut,overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth)};
    }""")

def inspect(browser, spec):
    root=Path(spec["root"]).resolve(strict=True)
    entry=spec["entry"]
    errors=[]
    files=set()
    findings=[]
    pending=[]
    results={}
    def serve(route):
        url=route.request.url
        if not url.startswith(ORIGIN):
            route.abort()
            return
        name=unquote(urlsplit(url).path[1:])
        target=root/name
        suffix=target.suffix.lower()
        if name=="favicon.ico" and not target.exists():
            route.fulfill(status=204)
            return
        if (not target.resolve().is_relative_to(root) or target.resolve()!=target.absolute() or
            any(part.startswith(".") or part.lower() in ("node_modules","__pycache__") for part in Path(name).parts)
            or suffix not in {".html",".htm",".css",".js",".mjs",".svg",".jpg",".jpeg",".png",".webp",".woff",".woff2",".ttf",".ico",".gif",".json",".wasm",".avif",".mp3",".mp4"}
            or not target.is_file() or target.stat().st_size>32*1024*1024):
            errors.append("资源不可读 "+name[:120])
            route.fulfill(status=404)
            return
        files.add(name)
        route.fulfill(body=target.read_bytes(),content_type=TYPES.get(suffix) or mimetypes.guess_type(name)[0] or "application/octet-stream",
                      headers={"Content-Security-Policy":"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'none'; form-action 'none'"})
    def open_page(width, deny=False):
        context=browser.new_context(viewport={"width":width,"height":844 if width==390 else 812},has_touch=True,accept_downloads=True,service_workers="block",offline=True)
        context.route("**/*",serve)
        if hasattr(context,"route_web_socket"):
            context.route_web_socket("**/*",lambda ws:ws.close())
        page=context.new_page()
        page.set_default_timeout(3500)
        page.on("pageerror",lambda e:errors.append(str(e)[:180]))
        if deny:
            page.add_init_script("Storage.prototype.setItem=()=>{throw new DOMException('Denied','QuotaExceededError')}")
        page.goto(ORIGIN+quote(entry),wait_until="load",timeout=7000)
        return page

    if spec.get("scenarios"):
        cases=[replay_scenario(open_page,s,spec.get("screens"),errors) for s in spec["scenarios"]]
        state="failed" if any(s["status"]=="failed" for s in cases) else (
            "observed" if all(s["status"]=="observed" for s in cases) else "pending")
        return {"status":state,
                "cases":cases,"files":sorted(files)}
    if spec.get("designWidths"):
        results["widthScan"]=[]
        for width in (320,768,1024):
            sample=open_page(width)
            try:
                sample.wait_for_timeout(90)
                results["widthScan"].append(width_scan(sample))
            finally:
                sample.context.close()
    page=open_page(1280)
    results["title"]=page.title()[:150]
    results["desktop"]=page.evaluate("document.documentElement.scrollWidth")
    # Packaging checks compare resources. A nonvisual script entry can be a valid sample.
    if not spec.get("compare") and not page.evaluate("""() => !!document.body?.innerText.trim() ||
        Array.from(document.querySelectorAll('svg,canvas,img,button,input,select,video,textarea,audio,[role]'))
        .some(e=>e.getClientRects().length && getComputedStyle(e).visibility!=='hidden')"""):
        pending.append("页面未发现可见内容，不能确认已渲染")
    if spec.get("quote") or spec.get("compare"):
        results["quote"]=page.evaluate("typeof globalThis.quote==='function' ? globalThis.quote(0,2,1)?.total : null")
    mobile=open_page(390)
    results["mobile"]=mobile.evaluate("document.documentElement.scrollWidth")
    if spec.get("mobile") and results["mobile"]>391:
        findings.append("390px 手机页面宽度为 "+str(results["mobile"])+"px，存在横向溢出")
    for label,p in [("desktop",page),("mobile",mobile)]:
        if spec.get("screens"):
            p.screenshot(path=str(Path(spec["screens"])/(label+".png")),animations="disabled")
    mobile_state="initial"
    try:
        if spec.get("order") and not errors:
            check_order(spec,page,mobile,open_page,results,findings,pending)
            mobile_state="order"
        if spec.get("download") and not errors:
            label=re.compile("下载|导出|download|export",re.I)
            button=mobile.get_by_role("button",name=label).or_(mobile.get_by_role("link",name=label))
            if button.count()!=1 or not button.is_enabled():
                pending.append("未找到唯一且可操作的下载入口，需核实目标或前置操作")
            else:
                if spec.get("mobile"):
                    try:
                        for name in (spec.get("mobileSample") or [])[1:]:
                            cart_button(mobile,{"name":name,"action":"plus"}).tap()
                        if spec.get("mobileSample") and spec.get("order"):
                            mobile_state="sampled"
                        measure_primary(mobile,button,spec,results,findings,pending)
                    except Exception as e:
                        if spec.get("requireVisibleDownload"):
                            pending.append("手机首屏用例未完成 · "+str(e)[:120])
                capture_layout(spec,page,mobile,results,mobile_state)
                check_download(spec,mobile,button,results,findings,pending)
    except Exception as error:
        pending.append(str(error)[:210])
    capture_layout(spec,page,mobile,results,mobile_state)
    for context in browser.contexts:
        context.close()
    return {"status":"failed" if findings or errors else "pending" if pending else "passed",
            "checks":results,"files":sorted(files),
            "reason":" · ".join((findings+list(dict.fromkeys(errors))+pending)[:6])}

def main():
    request=json.loads(sys.stdin.buffer.read().decode("utf-8"))
    with sync_playwright() as pw:
        browser=launch(pw)
        try:
            if request.get("probe"):
                return probe(browser)
            try:
                return inspect(browser,request)
            except Exception as error:
                return {"status":"pending","reason":str(error)[:260]}
        finally:
            browser.close()

try:
    result=main()
except Exception as error:
    result={"status":"environment","reason":str(error)[:200]}
print(json.dumps(result,ensure_ascii=True))
