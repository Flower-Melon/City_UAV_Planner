"""Scene-aware rectangular partitioning by dynamic programming.

The solver minimizes an explicit joint objective over ALL slicing partitions on
its compressed candidate grid (up to five leaves). This is not a proof of the
unrestricted rectangular-tiling optimum. Points and whole fire bboxes are hard
constraints; context, cluster integrity, shape and complexity are soft costs.
"""

from __future__ import annotations

from functools import lru_cache
import math
from time import perf_counter

import cv2
import numpy as np

from rectangular_zoning import validate_partition


PARTITION_VERSION = 'scene-dp-v1'


def spatial_groups(fire,aspect):
    """Scale-aware proximity graph with connected components for coherence."""
    if not fire:
        return [],.15
    points=np.array([d['point'] for d in fire],float)*[aspect,1]
    distances=np.sqrt(((points[:,None]-points[None,:])**2).sum(axis=2))
    np.fill_diagonal(distances,np.inf)
    nearest=np.min(distances,axis=1) if len(fire)>1 else np.array([.15])
    radius=float(np.clip(np.median(nearest)*1.25,.12,.24))
    labels=[-1]*len(fire)
    next_id=0
    for i in range(len(fire)):
        if labels[i]>=0:
            continue
        labels[i]=next_id; stack=[i]
        while stack:
            j=stack.pop()
            for k in np.where(distances[j]<=radius)[0]:
                if labels[int(k)]<0:
                    labels[int(k)]=next_id;stack.append(int(k))
        next_id+=1
    return labels,radius


def candidate_axis(fire,risk,axis,aspect,max_internal=11):
    """Influence envelopes, cluster gaps and low-density projection valleys."""
    dimension=risk.shape[1-axis]
    projection=risk.mean(axis=axis)
    options={}
    def add(value,weight):
        value=round(float(value),6)
        if .075<=value<=.925:
            options[value]=max(options.get(value,0),weight)
    for detection in fire:
        a,b=detection['bbox'][axis],detection['bbox'][axis+2]
        margin=max(.04/aspect if axis==0 else .04,(b-a)*.9)
        add(a-margin,1.2);add(b+margin,1.2)
    positions=sorted({d['point'][axis] for d in fire})
    for a,b in zip(positions,positions[1:]):
        if b-a>.055:
            add((a+b)/2,1.3+min(.5,b-a))
    for j in range(2,dimension-2):
        if projection[j]<=projection[j-1] and projection[j]<projection[j+1]:
            add((j+.5)/dimension,.7)
    selected=[]
    for value,weight in sorted(options.items(),key=lambda item:(-item[1],item[0])):
        # Keep candidate boundaries separated to control both complexity and
        # narrow strips; finer pixel detail still influences integrated cost.
        if all(abs(value-other)>=.045 for other in selected):
            selected.append(value)
            if len(selected)>=max_internal:
                break
    return [0.0]+sorted(selected)+[1.0]


def optimize_partition(fire,fields,image_size,max_zones=5,complexity=.065,grid_limit=11):
    if not 1<=max_zones<=5:
        raise ValueError('max_zones must be 1..5')
    if not math.isfinite(complexity) or complexity<0:
        raise ValueError('complexity must be finite and nonnegative')
    started=perf_counter()
    width,height=image_size
    aspect=width/height
    risk=np.asarray(fields['risk'],dtype=np.float64)
    edge=np.asarray(fields['scene_edges'],dtype=np.float64)
    if risk.ndim!=2 or edge.shape!=risk.shape or not np.all(np.isfinite(risk)):
        raise ValueError('Invalid influence fields')
    labels,group_radius=spatial_groups(fire,aspect)
    xs=candidate_axis(fire,risk,0,aspect,grid_limit)
    ys=candidate_axis(fire,risk,1,aspect,grid_limit)
    nx,ny=len(xs)-1,len(ys)-1
    gh,gw=risk.shape
    integral=np.pad(risk.cumsum(axis=0).cumsum(axis=1),((1,0),(1,0)))
    px=[round(x*gw) for x in xs];py=[round(y*gh) for y in ys]
    strengths=np.array([d.get('evidence_strength',.7) for d in fire])
    total_strength=max(1e-9,float(strengths.sum()))
    groups={g:tuple(i for i,label in enumerate(labels) if label==g) for g in set(labels)}
    points=[d['point'] for d in fire]
    boxes=[d['bbox'] for d in fire]
    contributions={}

    @lru_cache(None)
    def leaf(a,b,c,d):
        x0,y0,x1,y1=xs[a],ys[b],xs[c],ys[d]
        w,h=x1-x0,y1-y0
        surface=w*h
        physical_ratio=max(w*aspect/h,h/(w*aspect))
        if (w<.075 or h<.09 or surface<.024 or physical_ratio>6.5) and (a,b,c,d)!=(0,0,nx,ny):
            return math.inf,()
        ids=[]
        for i,(bx0,by0,bx1,by1) in enumerate(boxes):
            overlaps=min(x1,bx1)>max(x0,bx0)+1e-9 and min(y1,by1)>max(y0,by0)+1e-9
            inside=x0<=bx0+1e-9 and y0<=by0+1e-9 and x1>=bx1-1e-9 and y1>=by1-1e-9
            if overlaps and not inside:
                return math.inf,()
            if x0<points[i][0]<x1 and y0<points[i][1]<y1:
                ids.append(i)
            elif x0<=points[i][0]<=x1 and y0<=points[i][1]<=y1:
                # A point exactly on an interior shared boundary is illegal.
                if (x0==points[i][0] and x0>0) or (x1==points[i][0] and x1<1) or (y0==points[i][1] and y0>0) or (y1==points[i][1] and y1<1):
                    return math.inf,()
                ids.append(i)
        integral_sum=integral[py[d],px[c]]-integral[py[b],px[c]]-integral[py[d],px[a]]+integral[py[b],px[a]]
        # Pixel integral approximates a continuous influence integral.
        mass=float(integral_sum)/(gh*gw)
        shape_cost=.06*surface*max(0,physical_ratio-2.5)**2
        if ids:
            waste=.85*max(0,surface-mass)
            vectors=np.array([[points[i][0]*aspect,points[i][1]] for i in ids])
            weights=strengths[ids]
            mean=np.average(vectors,axis=0,weights=weights)
            spread=1.2*float((weights*((vectors-mean)**2).sum(axis=1)).sum())/total_strength
            load=.15*(float(weights.sum())/total_strength)**2
            cluster=0.0
            owned=set(ids)
            for group in groups.values():
                fraction=len(owned.intersection(group))/len(group)
                cluster+=.055*fraction*(1-fraction)
            base=waste+spread+load+cluster
        else:
            waste=spread=load=cluster=0.0
            base=2.6*mass
        cost=base+shape_cost
        contributions[(a,b,c,d)]={'influence_mass':round(mass,6),'area':round(surface,6),
                                 'background_waste':round(waste,6),'dispersion':round(spread,6),
                                 'task_load_cost':round(load,6),
                                 'shape_cost':round(shape_cost,6),'cluster_split_cost':round(cluster,6),
                                 'physical_aspect':round(physical_ratio,4),'leaf_cost':round(cost,6)}
        return cost,tuple(ids)

    @lru_cache(None)
    def cut_cost(a,b,c,d,axis,cut):
        if axis==0:
            column=min(gw-1,max(0,px[cut]));lo,hi=py[b],py[d]
            strength=float(risk[lo:hi,column].mean()) if hi>lo else 0
            boundary=float(edge[lo:hi,column].mean()) if hi>lo else 0
            length=(ys[d]-ys[b])/(aspect+1)
        else:
            row=min(gh-1,max(0,py[cut]));lo,hi=px[a],px[c]
            strength=float(risk[row,lo:hi].mean()) if hi>lo else 0
            boundary=float(edge[row,lo:hi].mean()) if hi>lo else 0
            length=(xs[c]-xs[a])*aspect/(aspect+1)
        return length*(.012+.10*strength-.006*boundary)

    decisions={}
    @lru_cache(None)
    def solve(a,b,c,d,k):
        if k==1:
            return leaf(a,b,c,d)[0]
        if (xs[c]-xs[a])*(ys[d]-ys[b])<k*.024:
            return math.inf
        best=math.inf;choice=None
        for axis,start,end in ((0,a,c),(1,b,d)):
            for cut in range(start+1,end):
                if axis==0:
                    first=(a,b,cut,d);second=(cut,b,c,d)
                else:
                    first=(a,b,c,cut);second=(a,cut,c,d)
                # A cut through any relevant flame bbox cannot produce a valid
                # leaf descendant; prune it before recursively exploring.
                blocked=False
                for bx0,by0,bx1,by1 in boxes:
                    if min(xs[c],bx1)<=max(xs[a],bx0) or min(ys[d],by1)<=max(ys[b],by0):
                        continue
                    if (bx0<xs[cut]<bx1) if axis==0 else (by0<ys[cut]<by1):
                        blocked=True;break
                if blocked:
                    continue
                boundary_cost=cut_cost(a,b,c,d,axis,cut)
                for left_count in range(1,k):
                    left=solve(*first,left_count)
                    if not math.isfinite(left):
                        continue
                    right=solve(*second,k-left_count)
                    candidate=left+right+boundary_cost
                    if candidate<best-1e-12:
                        best=candidate;choice=(first,left_count,second,k-left_count)
        if choice is not None:
            decisions[(a,b,c,d,k)]=choice
        return best

    candidates=[]
    for k in range(1,max_zones+1):
        loss=solve(0,0,nx,ny,k)
        if math.isfinite(loss):
            candidates.append({'zone_count':k,'partition_loss':round(loss,8),
                               'complexity_cost':round(complexity*(k-1),8),
                               'objective':round(loss+complexity*(k-1),8)})
    selected=min(candidates,key=lambda v:(v['objective'],v['zone_count']))
    leaves=[]
    def trace(bounds,k):
        if k==1:
            leaves.append(bounds);return
        first,lk,second,rk=decisions[(*bounds,k)]
        trace(first,lk);trace(second,rk)
    trace((0,0,nx,ny),selected['zone_count'])
    leaves.sort(key=lambda box:(ys[box[1]],xs[box[0]]))
    zones=[];zone_details=[]
    for bounds in leaves:
        a,b,c,d=bounds
        _,ids=leaf(*bounds)
        core_area=sum(fire[i].get('bright_area_fraction',0) for i in ids)
        high=len(ids)>=2 or core_area>=.0006
        risk_level=('High' if high else 'Low') if ids else 'Monitor'
        if ids:
            if len(ids)>=2:
                reason=f'检出 {len(ids)} 处火情目标（聚集/多点），划为 High 高危区。'
            elif high:
                reason='检出 1 处大面积高强度火情目标，划为 High 高危区。'
            else:
                reason='检出 1 处零星火情目标，划为 Low 低危区。'
        else:
            reason='高空未检出火情目标，划为 Monitor 防漏检巡查区。'
        zone_id=f'zone_{len(zones)}'
        zones.append({'id':zone_id,'risk_level':risk_level,
                      'coordinates':[[xs[a],ys[b]],[xs[c],ys[b]],[xs[c],ys[d]],[xs[a],ys[d]]],
                      'fire_points':[list(points[i]) for i in ids],'reason':reason,
                      'boundary_description':'全局候选网格动态规划，兼顾火势影响、聚类完整性、地物边缘和矩形紧凑度。'})
        zone_details.append(dict(contributions[bounds],id=zone_id,fire_ids=[fire[i].get('id',f'F{i+1:02d}') for i in ids],
                                 bright_area_fraction=round(core_area,8),cluster_ids=sorted({labels[i] for i in ids})))
    checks=validate_partition(zones,points,boxes,max_zones)
    diagnostics={'version':PARTITION_VERSION,'selected_zone_count':len(zones),'max_zones':max_zones,
                 'complexity':complexity,'candidates_by_count':candidates,'candidate_x':xs,'candidate_y':ys,
                 'objective_weights':{'background_waste':.85,'dispersion':1.2,'task_load':.15,
                                      'shape':.06,'cluster_split':.055,'monitor_context':2.6},
                 'solver':'exact dynamic programming within compressed-grid slicing partitions',
                 'cluster_labels':labels,'cluster_radius_in_image_heights':round(group_radius,5),
                 'evaluated_states':solve.cache_info().currsize,'leaf_states':leaf.cache_info().currsize,
                 'seconds':round(perf_counter()-started,4),'zone_details':zone_details,'checks':checks}
    return zones,diagnostics
