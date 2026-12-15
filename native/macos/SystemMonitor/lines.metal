#include <metal_stdlib>
using namespace metal;
struct U{float w,h,t,scale;};
struct Line{float l,r,top,bottom,red,green,blue,speed,offset,duration,n,area,mini,live,start,pad;};
struct V{float4 pos [[position]];uint id [[flat]];};
vertex V vs(uint i [[vertex_id]],uint id [[instance_id]],constant U &u [[buffer(0)]],device const Line *ls [[buffer(1)]],device const float2 *pts [[buffer(2)]]){
 Line s=ls[id];float d=clamp(u.t+s.offset,0.f,s.duration)*s.speed;
 float x=(i==1||i==2||i==5)?s.r+4:max(s.l-4,pts[int(s.start)].x-d-4);
 float y=(i==0||i==1||i==4)?s.top:s.bottom;
 return {float4(2*x/u.w-1,1-2*y/u.h,0,1),id};
}
fragment float4 fs(V v [[stage_in]],constant U &u [[buffer(0)]],device const Line *ls [[buffer(1)]],device const float2 *pts [[buffer(2)]]){
 Line s=ls[v.id];float d=clamp(u.t+s.offset,0.f,s.duration)*s.speed;
 float2 q=v.pos.xy/u.scale;float x=clamp(q.x,s.l,s.r)+d;
 int a=int(s.start),b=a+int(s.n)-1,lo=a,hi=b;
 while(hi-lo>1){int m=(hi+lo)/2;if(pts[m].x<x)lo=m;else hi=m;}
 float2 p=pts[lo],r=pts[hi];float yy=mix(p.y,r.y,clamp((x-p.x)/max(.0001f,r.x-p.x),0.f,1.f));
 float dist=999;
 for(int i=max(a,lo-1);i<=min(b-1,lo+1);i++){
  float2 edge=pts[i+1]-pts[i],z=q+float2(d,0)-pts[i];
  dist=min(dist,length(z-edge*clamp(dot(z,edge)/max(.00001f,dot(edge,edge)),0.f,1.f)));
 }
 float rad=s.mini>.5?.7:1.;
 float alpha=(q.x>=s.l&&q.x<=s.r&&x>=pts[a].x&&x<=pts[b].x)?max(1.-smoothstep(rad-.3,rad+.3,dist),q.y>=yy?s.area*.09:0.):0.;
 if(s.live>.5&&abs(q.x-s.r)<4){
   int j=b;while(j>a&&pts[j-1].x>s.r+d)j--;
   float2 one=pts[max(a,j-1)],two=pts[j];float cy=mix(one.y,two.y,clamp((s.r+d-one.x)/max(.0001f,two.x-one.x),0.f,1.f));
   float radius=s.mini>.5?2.:3.4;
   alpha=max(alpha,1.-smoothstep(radius-.3,radius+.3,length(q-float2(s.r,cy))));
 }
 return float4(float3(s.red,s.green,s.blue)*alpha,alpha);
}
