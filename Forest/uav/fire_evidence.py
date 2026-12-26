"""Scene-adapted fire evidence: YOLO, hysteresis radiometry, and ROI verification.

Radiometric values here are RGB appearance, not temperatures. Rule-only fire
proposals remain explicitly reviewable; confidence is never fabricated for them.
"""

from __future__ import annotations

import math
import cv2
import numpy as np

def starts(length, tile_size, overlap):
    if length <= tile_size:
        return [0]
    step = max(1, round(tile_size * (1 - overlap)))
    return sorted(set(list(range(0, length - tile_size + 1, step)) + [length - tile_size]))


def fuse_detections(detections, iou_threshold=0.45, containment_threshold=0.75):
    """Class-specific NMS, also merging nested boxes from full/tiled passes."""
    kept = []
    for detection in sorted(detections, key=lambda d: (-d['confidence'], d['bbox'], d['pass'])):
        a = detection['bbox']
        aa = (a[2] - a[0]) * (a[3] - a[1])
        duplicate = False
        for other in kept:
            if detection['class_id'] != other['class_id']:
                continue
            b = other['bbox']
            ba = (b[2] - b[0]) * (b[3] - b[1])
            inter = max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))
            if inter / max(aa + ba - inter, 1e-12) >= iou_threshold or inter / max(min(aa, ba), 1e-12) >= containment_threshold:
                duplicate = True
                break
        if not duplicate:
            kept.append(dict(detection))
    return sorted(kept, key=lambda d: (d['class_id'], d['point'][1], d['point'][0]))


EVIDENCE_VERSION = 'multiscale-radiometry-v2'
SMOKE_MIN_CONF = 0.45
SMOKE_MIN_AREA_FRAC = 0.0008
SMOKE_MIN_SIDE_FRAC = 0.033
SMOKE_BORDER_MARGIN = 0.01


def _filter_smoke(image, detections):
    """Filter low-confidence, rock-sized, dark, saturated, and skybox smoke false positives."""
    fused = fuse_detections([d for d in detections if d['class_name'].lower() == 'smoke'])
    h, w = image.shape[:2]
    min_side = max(18, round(min(w, h) * SMOKE_MIN_SIDE_FRAC))
    kept = []
    rejected = []
    for d in fused:
        if d['confidence'] < SMOKE_MIN_CONF:
            rejected.append(dict(d, rejection_reason='low_smoke_confidence'))
            continue
        x0, y0, x1, y1 = d['bbox']
        bw, bh = (x1 - x0) * w, (y1 - y0) * h
        area = (x1 - x0) * (y1 - y0)
        if area < SMOKE_MIN_AREA_FRAC or min(bw, bh) < min_side:
            rejected.append(dict(d, rejection_reason='tiny_smoke_box'))
            continue
        crop = image[
            int(y0 * h):max(int(y0 * h) + 1, math.ceil(y1 * h)),
            int(x0 * w):max(int(x0 * w) + 1, math.ceil(x1 * w)),
        ]
        mean_b, mean_g, mean_r = [float(v) for v in crop.mean(axis=(0, 1))]
        hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
        mean_s = float(hsv[:, :, 1].mean())
        mean_v = float(hsv[:, :, 2].mean())
        touches_border = (
            x0 < SMOKE_BORDER_MARGIN
            or y0 < SMOKE_BORDER_MARGIN
            or x1 > 1 - SMOKE_BORDER_MARGIN
            or y1 > 1 - SMOKE_BORDER_MARGIN
        )
        sky_like = mean_b > mean_r + 10.0 and mean_v > 140.0
        if sky_like or (touches_border and (area < 0.003 or d['confidence'] < 0.60)):
            rejected.append(dict(d, rejection_reason='edge_or_sky_smoke_candidate'))
            continue
        if mean_v < 45.0 or mean_s > 110.0:
            rejected.append(dict(d, rejection_reason='non_smoke_appearance'))
            continue
        kept.append(d)
    return kept, rejected


def flame_components(image):
    """Hysteresis: warm support components must contain bright red/orange seeds.

    Large dim-yellow crowns fail the seed criterion. Closing and proximity
    merging join lobes of a single flame, rather than labelling each hot pixel.
    All thresholds scale to a 2160px image height for this rendered dataset.
    """
    h,w = image.shape[:2]
    b,g,r = [channel.astype(np.float32) for channel in cv2.split(image)]
    support = (r>=150)&(g>=55)&(r>=g+10)&(g>=b+8)&(r>=1.4*b)
    seed = (r>=245)&(g>=100)&(r>=g+12)&(g>=b+15)&(r>=1.5*b)
    kernel_size = max(3,round(h/2160*5)//2*2+1)
    joined = cv2.morphologyEx(support.astype(np.uint8),cv2.MORPH_CLOSE,
                            cv2.getStructuringElement(cv2.MORPH_ELLIPSE,(kernel_size,kernel_size)))
    n,labels,stats,_ = cv2.connectedComponentsWithStats(joined,8)
    seed_counts = np.bincount(labels[seed].ravel(),minlength=n)
    scale = (h/2160)**2
    ids = [i for i in range(1,n) if seed_counts[i]>=max(3,round(4*scale))
           and stats[i,4]>=max(8,round(10*scale))]
    parents = list(range(len(ids)))

    def find(i):
        while i != parents[i]:
            parents[i] = parents[parents[i]]
            i = parents[i]
        return i

    gap = max(5,h*.008)
    for i,a in enumerate(ids):
        ax,ay,aw,ah,_ = stats[a]
        for j in range(i):
            bx,by,bw,bh,_ = stats[ids[j]]
            dx = max(0,ax-(bx+bw),bx-(ax+aw))
            dy = max(0,ay-(by+bh),by-(ay+ah))
            if math.hypot(dx,dy)<=gap:
                parents[find(i)] = find(j)
    groups = {}
    for i,component in enumerate(ids):
        groups.setdefault(find(i),[]).append(component)
    result = []
    for members in groups.values():
        x0 = min(int(stats[i,0]) for i in members)
        y0 = min(int(stats[i,1]) for i in members)
        x1 = max(int(stats[i,0]+stats[i,2]) for i in members)
        y1 = max(int(stats[i,1]+stats[i,3]) for i in members)
        selected = np.isin(labels[y0:y1,x0:x1],members) & seed[y0:y1,x0:x1]
        yy,xx = np.where(selected)
        # Bright-core weighted location resists diffuse smoke and long empty bboxes.
        cx = float(xx.mean()+x0) if len(xx) else (x0+x1)/2
        cy = float(yy.mean()+y0) if len(yy) else (y0+y1)/2
        result.append({'bbox':[round(x0/w,6),round(y0/h,6),round(x1/w,6),round(y1/h,6)],
                       'point':[round(cx/w,6),round(cy/h,6)],
                       'bright_pixels':int(sum(seed_counts[i] for i in members)),
                       'support_pixels':int(sum(stats[i,4] for i in members)),
                       'lobes':len(members)})
    return sorted(result,key=lambda c:(c['point'][1],c['point'][0])),seed,support


def _predict_windows(model,image,windows,imgsz,device,conf=.10):
    h,w = image.shape[:2]
    detections = []
    for x0,y0,x1,y1,tag in windows:
        frame = np.ascontiguousarray(image[y0:y1,x0:x1])
        result = model.predict(frame,imgsz=imgsz,conf=conf,iou=.5,device=device,
                               half=device!='cpu',max_det=300,verbose=False)[0]
        for a,b,c,d,score,class_id in result.boxes.data.cpu().tolist():
            if tag.startswith('tile') and ((x0>0 and a<2) or (y0>0 and b<2)
                                          or (x1<w and c>x1-x0-2) or (y1<h and d>y1-y0-2)):
                continue
            box = [round(max(0,min(1,(a+x0)/w)),6),round(max(0,min(1,(b+y0)/h)),6),
                   round(max(0,min(1,(c+x0)/w)),6),round(max(0,min(1,(d+y0)/h)),6)]
            if box[2]<=box[0] or box[3]<=box[1]:
                continue
            detections.append({'bbox':box,'point':[round((box[0]+box[2])/2,6),round((box[1]+box[3])/2,6)],
                               'class_id':int(class_id),'class_name':model.names[int(class_id)],
                               'confidence':round(score,6),'pass':tag})
    return detections


def _overlap(a,b):
    inter = max(0,min(a[2],b[2])-max(a[0],b[0]))*max(0,min(a[3],b[3])-max(a[1],b[1]))
    small = min((a[2]-a[0])*(a[3]-a[1]),(b[2]-b[0])*(b[3]-b[1]))
    return inter/max(small,1e-12)


def detect_evidence(model,image,device='cpu',imgsz=1280):
    h,w = image.shape[:2]
    components,seed,support = flame_components(image)
    windows = [(0,0,w,h,'full')]
    for tile_size in (1536,1024):
        if max(h,w)<=tile_size:
            continue
        for y in starts(h,tile_size,.25):
            for x in starts(w,tile_size,.25):
                windows.append((x,y,min(w,x+tile_size),min(h,y+tile_size),f'tile{tile_size}_{x}_{y}'))
    raw = _predict_windows(model,image,windows,imgsz,device)
    # Recheck visually hot candidates at native local scale, even when the
    # coarse model failed. ROI predictions still come from the same YOLO model.
    rois = []
    for i,c in enumerate(components):
        if c['bright_pixels']<8*(h/2160)**2:
            continue
        x,y = c['point'][0]*w,c['point'][1]*h
        side = min(max(256,round(max((c['bbox'][2]-c['bbox'][0])*w,
                                    (c['bbox'][3]-c['bbox'][1])*h)*5)),768)
        x0,y0 = max(0,min(w-side,round(x-side/2))),max(0,min(h-side,round(y-side/2)))
        rois.append((x0,y0,min(w,x0+side),min(h,y0+side),f'roi_{i}'))
    raw += _predict_windows(model,image,rois,640,device,conf=.08)
    # For low-altitude views the flame can fill the crop. Check the whole
    # scene at a smaller scale, keeping only matches to existing hot regions.
    overview = bool(components) and imgsz > 320 and max(w, h) > 320
    if overview:
        compact = _predict_windows(model, image, [(0, 0, w, h, 'overview_320')], 320, device)
        raw.extend(d for d in compact if d['class_name'].lower() == 'fire'
                   and any(_overlap(d['bbox'], c['bbox']) > .12 for c in components))
    fire_candidates = [d for d in raw if d['class_name'].lower()=='fire']
    used = set()
    fire = []
    for component in components:
        matches = [(i,d) for i,d in enumerate(fire_candidates) if _overlap(d['bbox'],component['bbox'])>.12]
        used.update(i for i,_ in matches)
        best = max((d['confidence'] for _,d in matches),default=None)
        strong = component['bright_pixels']>=max(8,round(12*(h/2160)**2)) and component['support_pixels']>=max(20,round(30*(h/2160)**2))
        if best is None and not strong:
            continue
        box = component['bbox']
        # Preserve the full flame extent if the detector agrees and is local.
        for _,d in matches:
            db = d['bbox']
            if (db[2]-db[0])*(db[3]-db[1]) <= 12*(box[2]-box[0])*(box[3]-box[1]):
                box = [min(box[0],db[0]),min(box[1],db[1]),max(box[2],db[2]),max(box[3],db[3])]
        sources = sorted(set(d['pass'] for _,d in matches))
        fire.append(dict(component,bbox=box,class_name='fire',confidence=best,
                         source='yolo+radiometry' if matches else 'radiometry',
                         evidence_passes=sources,review_required=best is None or best<.25,
                         evidence_strength=round(min(1,.45+.15*math.log1p(component['bright_pixels']/12)+(.15 if matches else 0)),6)))
    rejected = []
    # Keep dim/partially occluded flames supported by YOLO plus true emissive core pixels,
    # while rejecting sunlit autumn foliage and retaining candidates in an auditable rejected collection.
    leftovers = fuse_detections([d for i, d in enumerate(fire_candidates) if i not in used])
    b, g, r = [channel.astype(np.int16) for channel in cv2.split(image)]
    hot_core = (r >= 240) & (g >= 85) & (r >= g + 12) & (g >= b + 12) & (r >= 1.45 * b)
    for d in leftovers:
        x0, y0, x1, y1 = d['bbox']
        crop_seed = seed[int(y0 * h):max(int(y0 * h) + 1, math.ceil(y1 * h)), int(x0 * w):max(int(x0 * w) + 1, math.ceil(x1 * w))]
        count = int(crop_seed.sum())
        crop_hot = hot_core[int(y0 * h):max(int(y0 * h) + 1, math.ceil(y1 * h)), int(x0 * w):max(int(x0 * w) + 1, math.ceil(x1 * w))]
        hot_count = int(crop_hot.sum())
        crop_support = support[int(y0 * h):max(int(y0 * h) + 1, math.ceil(y1 * h)), int(x0 * w):max(int(x0 * w) + 1, math.ceil(x1 * w))]
        warm_count = int(crop_support.sum())
        # 12-21: a real (even dim) flame is an emissive blob, so hot-core pixels make up a large share of
        # its warm pixels (rendered fires ~60%). Sunlit yellow crowns are large warm areas with only a few
        # specular hot pixels (0.85% on the 12-21 PIE false positive), so require at least 5%.
        if (count >= 2 or hot_count >= 3) and d['confidence'] >= .30 and hot_count >= .05 * warm_count:
            if not any(_overlap(d['bbox'], f['bbox']) > .15 or
                       math.hypot((d['point'][0] - f['point'][0]) * w / h, d['point'][1] - f['point'][1]) < .035 for f in fire):
                fire.append(dict(d, source='yolo+weak_radiometry', bright_pixels=count, support_pixels=int(crop_seed.size),
                                 evidence_strength=.55, review_required=True, evidence_passes=[d['pass']]))
        else:
            rejected.append(dict(d, rejection_reason='insufficient_joint_flame_evidence', bright_pixels=count, hot_pixels=hot_count,
                                 warm_pixels=warm_count))
    fire = sorted(fire, key=lambda f: (f['point'][1], f['point'][0]))
    for i, f in enumerate(fire):
        f['id'] = f'F{i+1:02d}'
        f['bright_area_fraction'] = round(f['bright_pixels'] / (h * w), 8)
    smoke, rejected_smoke = _filter_smoke(image, raw)
    rejected.extend(rejected_smoke)
    return {'version':EVIDENCE_VERSION,'fire':fire,'smoke':smoke,'raw_detections':raw,
            'rejected_candidates':rejected,'radiometric_components':components,
            'inference_passes':len(windows)+len(rois)+int(overview),
            'review_flags':(['rule_only_fire_needs_review'] if any(f['source']=='radiometry' for f in fire) else [])
                           +(['weak_evidence_fire_needs_review'] if any(f['review_required'] and f['source']!='radiometry' for f in fire) else [])}


def influence_fields(image,fire,smoke=(),shape=(90,160)):
    """Multi-scale soft influence; not calibrated danger or temperature.

    Anisotropic kernels use box shape and visual evidence. A local haze proxy
    affects the field only near confirmed/proposed fire, not across grey rocks.
    """
    gh,gw = shape
    h,w = image.shape[:2]
    yy,xx = np.mgrid[0:gh,0:gw].astype(np.float32)
    xx=(xx+.5)/gw; yy=(yy+.5)/gh
    field=np.zeros(shape,np.float32)
    kernels=[]
    for d in fire:
        x,y=d['point'];a,b,c,e=d['bbox']
        rx = max(.022,(c-a)*1.8,.045*h/w)
        ry = max(.032,(e-b)*1.8,.045)
        strength = float(d.get('evidence_strength',.7))
        core=np.exp(-.5*(((xx-x)/rx)**2+((yy-y)/ry)**2))
        halo=np.exp(-.5*(((xx-x)/(rx*2.2))**2+((yy-y)/(ry*2.2))**2))
        kernel = strength*(.78*core+.22*halo)
        kernels.append(kernel)
        field=1-(1-field)*(1-kernel)
    small=cv2.resize(image,(gw,gh),interpolation=cv2.INTER_AREA)
    hsv=cv2.cvtColor(small,cv2.COLOR_BGR2HSV).astype(np.float32)
    haze=(1-hsv[:,:,1]/255)*np.clip((hsv[:,:,2]-45)/140,0,1)
    field=np.clip(field*(1+.30*haze),0,1)
    for d in smoke:
        x,y=d['point'];a,b,c,e=d['bbox']
        plume=np.exp(-.5*(((xx-x)/max(.025,(c-a)/2))**2+((yy-y)/max(.04,(e-b)/2))**2))
        field=np.maximum(field,.3*plume)
    grey=cv2.cvtColor(small,cv2.COLOR_BGR2GRAY)
    edges=cv2.GaussianBlur(cv2.Canny(grey,35,95).astype(np.float32)/255,(3,3),0)
    return {'risk':field,'scene_edges':edges,'haze_proxy':haze,'kernels':kernels,
            'shape':[gh,gw],'meaning':'relative visual influence, not calibrated probability'}
