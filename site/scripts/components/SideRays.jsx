import { useMediaQuery } from "../sharedUi.jsx";
/*!
 * Side Rays adapted from React Bits.
 * Copyright (c) 2026 David Haz.
 * MIT + Commons Clause License Condition v1.0.
 * Full notice: THIRD_PARTY_NOTICES.md
 */
import { useEffect, useRef, useState } from "react";
import { Mesh, Program, Renderer, Triangle } from "ogl";

const VERTEX_SHADER = `
attribute vec2 position;
void main() {
  gl_Position = vec4(position, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
precision highp float;

uniform float iTime;
uniform vec2 iResolution;
uniform float iSpeed;
uniform vec3 iRayColor1;
uniform vec3 iRayColor2;
uniform float iIntensity;
uniform float iSpread;
uniform float iFlipX;
uniform float iFlipY;
uniform float iTilt;
uniform float iSaturation;
uniform float iBlend;
uniform float iFalloff;
uniform float iOpacity;

float rayStrength(vec2 raySource, vec2 rayRefDirection, vec2 coord, float seedA, float seedB, float speed) {
  vec2 sourceToCoord = coord - raySource;
  float cosAngle = dot(normalize(sourceToCoord), rayRefDirection);
  return clamp(
    (0.45 + 0.15 * sin(cosAngle * seedA + iTime * speed)) +
    (0.3 + 0.2 * cos(-cosAngle * seedB + iTime * speed)),
    0.0, 1.0
  ) * clamp((iResolution.x - length(sourceToCoord)) / iResolution.x, 0.5, 1.0);
}

void main() {
  vec2 fragCoord = gl_FragCoord.xy;
  if (iFlipX > 0.5) fragCoord.x = iResolution.x - fragCoord.x;
  if (iFlipY > 0.5) fragCoord.y = iResolution.y - fragCoord.y;

  vec2 coord = vec2(fragCoord.x, iResolution.y - fragCoord.y);
  vec2 rayPos = vec2(iResolution.x * 1.1, -0.5 * iResolution.y);

  float tiltRad = iTilt * 3.14159265 / 180.0;
  float cs = cos(tiltRad);
  float sn = sin(tiltRad);
  vec2 rel = coord - rayPos;
  vec2 tiltedCoord = vec2(rel.x * cs - rel.y * sn, rel.x * sn + rel.y * cs) + rayPos;

  float halfSpread = iSpread * 0.275;
  vec2 rayRefDir1 = normalize(vec2(cos(0.785398 + halfSpread), sin(0.785398 + halfSpread)));
  vec2 rayRefDir2 = normalize(vec2(cos(0.785398 - halfSpread), sin(0.785398 - halfSpread)));

  vec4 rays1 = vec4(iRayColor1, 1.0) * rayStrength(rayPos, rayRefDir1, tiltedCoord, 36.2214, 21.11349, iSpeed);
  vec4 rays2 = vec4(iRayColor2, 1.0) * rayStrength(rayPos, rayRefDir2, tiltedCoord, 22.3991, 18.0234, iSpeed * 0.2);
  vec4 color = rays1 * (1.0 - iBlend) * 0.9 + rays2 * iBlend * 0.9;

  float distanceToLight = length(fragCoord.xy - vec2(rayPos.x, iResolution.y - rayPos.y)) / iResolution.y;
  float brightness = iIntensity * 0.4 / pow(max(distanceToLight, 0.001), iFalloff);
  // Carry some of the same moving rays down the right side of the glass.
  vec2 uv = coord / iResolution;
  float reflectedLight = smoothstep(0.15, 0.48, uv.y)
    * (1.0 - smoothstep(0.52, 0.86, uv.y))
    * smoothstep(0.12, 0.88, uv.x);
  color.rgb *= brightness + reflectedLight * 0.85;

  float gray = dot(color.rgb, vec3(0.299, 0.587, 0.114));
  color.rgb = mix(vec3(gray), color.rgb, iSaturation * (1.0 - 0.7 * reflectedLight));
  color.a = max(color.r, max(color.g, color.b)) * iOpacity;
  gl_FragColor = color;
}`;

function hexToRgb(hex) {
  var match = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return match
    ? [parseInt(match[1], 16) / 255, parseInt(match[2], 16) / 255, parseInt(match[3], 16) / 255]
    : [1, 1, 1];
}

function SideRays({
  speed = 0.55,
  rayColor1 = "#f4f8ff",
  rayColor2 = "#4f91ff",
  intensity = 2,
  spread = 2,
  saturation = 1.15,
  blend = 0.75,
  falloff = 1.6,
  opacity = 1
}) {
  var containerRef = useRef(null);
  var reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  var [visible, setVisible] = useState(true);

  useEffect(function observeVisibility() {
    var container = containerRef.current;
    if (!container || typeof IntersectionObserver !== "function") return undefined;
    var observer = new IntersectionObserver(function update(entries) {
      setVisible(Boolean(entries[0] && entries[0].isIntersecting));
    }, { threshold: 0.05 });
    observer.observe(container);
    return function cleanup() { observer.disconnect(); };
  }, []);

  useEffect(function renderRays() {
    var container = containerRef.current;
    if (!container || !visible) return undefined;
    if (reducedMotion) {
      container.classList.add("is-static");
      return undefined;
    }

    var renderer;
    var frame = 0;
    var resizeObserver;
    try {
      renderer = new Renderer({
        // The soft light now covers the product stage as well as the heading.
        dpr: 0.5,
        alpha: true,
        antialias: false
      });
    } catch (error) {
      container.classList.add("is-static");
      return undefined;
    }

    container.classList.remove("is-static");
    var gl = renderer.gl;
    gl.canvas.style.display = "block";
    gl.canvas.style.width = "100%";
    gl.canvas.style.height = "100%";
    container.replaceChildren(gl.canvas);

    var uniforms = {
      iTime: { value: 0 },
      iResolution: { value: [1, 1] },
      iSpeed: { value: speed },
      iRayColor1: { value: hexToRgb(rayColor1) },
      iRayColor2: { value: hexToRgb(rayColor2) },
      iIntensity: { value: intensity },
      iSpread: { value: spread },
      iFlipX: { value: 0 },
      iFlipY: { value: 0 },
      iTilt: { value: 0 },
      iSaturation: { value: saturation },
      iBlend: { value: blend },
      iFalloff: { value: falloff },
      iOpacity: { value: opacity }
    };
    var geometry = new Triangle(gl);
    var program = new Program(gl, {
      vertex: VERTEX_SHADER,
      fragment: FRAGMENT_SHADER,
      uniforms: uniforms
    });
    var mesh = new Mesh(gl, { geometry: geometry, program: program });

    function resize() {
      var width = Math.max(1, container.clientWidth);
      var height = Math.max(1, container.clientHeight);
      renderer.setSize(width, height);
      uniforms.iResolution.value = [width * renderer.dpr, height * renderer.dpr];
    }

    // The diffuse background moves slowly. Keep its clock in real time while
    // letting text, scrolling and the interactive frames use the display rate.
    var frameInterval = 1000 / 30;
    var nextDraw = 0;
    function loop(time) {
      if (time + 0.5 >= nextDraw) {
        uniforms.iTime.value = time * 0.001;
        renderer.render({ scene: mesh });
        nextDraw = Math.max(nextDraw + frameInterval, time + frameInterval - 0.5);
      }
      frame = requestAnimationFrame(loop);
    }

    resize();
    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(resize);
      resizeObserver.observe(container);
    } else {
      window.addEventListener("resize", resize);
    }
    frame = requestAnimationFrame(loop);

    return function cleanup() {
      cancelAnimationFrame(frame);
      if (resizeObserver) resizeObserver.disconnect();
      else window.removeEventListener("resize", resize);
      try {
        var loseContext = gl.getExtension("WEBGL_lose_context");
        if (loseContext) loseContext.loseContext();
      } catch (error) {}
      container.replaceChildren();
    };
  }, [reducedMotion, visible, speed, rayColor1, rayColor2, intensity, spread, saturation, blend, falloff, opacity]);

  return <div className="side-rays-container" ref={containerRef} />;
}

export default SideRays;
