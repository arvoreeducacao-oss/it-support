import math, random
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

S = 1024
body = (56, 178, 172)      # teal
body_dark = (26, 120, 115)
body_light = (120, 222, 216)
cap = (40, 54, 84)         # worn navy cap
bg = (225, 245, 243)       # light tinted background
random.seed(7)

img = Image.new("RGBA", (S, S), bg + (255,))
d = ImageDraw.Draw(img)

# elliptical drop shadow
sh = Image.new("RGBA", (S, S), (0, 0, 0, 0))
ds = ImageDraw.Draw(sh)
ds.ellipse([S*0.24, S*0.80, S*0.76, S*0.90], fill=(20, 60, 58, 120))
sh = sh.filter(ImageFilter.GaussianBlur(22))
img.alpha_composite(sh)

# rounded-square body
m = S*0.17
box = [m, m*1.05, S-m, S-m*0.9]
r = (box[2]-box[0]) * 0.33
d.rounded_rectangle(box, radius=r, fill=body + (255,))

# 3D matte shading: radial light from top-left
grad = Image.new("L", (S, S), 0)
gd = ImageDraw.Draw(grad)
cx, cy = S*0.40, S*0.36
maxd = S*0.62
for i in range(60, 0, -1):
    rr = maxd * i/60
    val = int(150 * (i/60))
    gd.ellipse([cx-rr, cy-rr, cx+rr, cy+rr], fill=val)
grad = grad.filter(ImageFilter.GaussianBlur(40))
light = Image.new("RGBA", (S, S), body_light + (255,))
mask_body = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask_body).rounded_rectangle(box, radius=r, fill=255)
from PIL import ImageChops
hl_mask = ImageChops.multiply(grad, mask_body)
img.paste(light, (0, 0), hl_mask)

# bottom-right shade
shade = Image.new("L", (S, S), 0)
sd = ImageDraw.Draw(shade)
for i in range(50, 0, -1):
    rr = maxd * i/50
    sd.ellipse([S*0.72-rr, S*0.74-rr, S*0.72+rr, S*0.74+rr], fill=int(110*(i/50)))
shade = shade.filter(ImageFilter.GaussianBlur(45))
dark = Image.new("RGBA", (S, S), body_dark + (255,))
img.paste(dark, (0, 0), ImageChops.multiply(shade, mask_body))

# top-left glossy highlight
gl = Image.new("RGBA", (S, S), (0,0,0,0))
ImageDraw.Draw(gl).ellipse([S*0.26, S*0.24, S*0.44, S*0.40], fill=(255,255,255,120))
gl = gl.filter(ImageFilter.GaussianBlur(14))
img.alpha_composite(gl)

d = ImageDraw.Draw(img)

# worn beanie across the top (accessory worn on the head)
beanie = [m*0.98, m*0.82, S-m*0.98, m*1.9]
d.rounded_rectangle(beanie, radius=(beanie[2]-beanie[0])*0.30, fill=cap+(255,))
# beanie fold band
d.rounded_rectangle([m*0.98, m*1.66, S-m*0.98, m*2.02], radius=40, fill=(30, 42, 68, 255))
# pom-pom on top
d.ellipse([S*0.47, m*0.66, S*0.53, m*0.92], fill=body_light+(255,))

# blush (pink, composited bright)
for bx in (S*0.355, S*0.645):
    bl = Image.new("RGBA",(S,S),(0,0,0,0))
    ImageDraw.Draw(bl).ellipse([bx-S*0.058, S*0.605-S*0.032, bx+S*0.058, S*0.605+S*0.032], fill=(255,120,140,200))
    bl = bl.filter(ImageFilter.GaussianBlur(15))
    img.alpha_composite(bl)

d = ImageDraw.Draw(img)
# eyes
for ex in (S*0.40, S*0.60):
    d.ellipse([ex-S*0.045, S*0.50-S*0.055, ex+S*0.045, S*0.50+S*0.055], fill=(30,35,45,255))
    d.ellipse([ex-S*0.008, S*0.475-S*0.012, ex+S*0.028, S*0.475+S*0.02], fill=(255,255,255,255))
# small smile
d.arc([S*0.44, S*0.54, S*0.56, S*0.64], start=15, end=165, fill=(30,35,45,255), width=9)

# subtle grain inside body
noise = Image.new("L",(S,S),0)
npx = noise.load()
for _ in range(S*S//18):
    x=random.randint(0,S-1); y=random.randint(0,S-1); npx[x,y]=random.randint(0,40)
noise = noise.filter(ImageFilter.GaussianBlur(0.4))
grain = Image.new("RGBA",(S,S),(255,255,255,0))
grain.putalpha(ImageChops.multiply(noise, mask_body))
img.alpha_composite(grain)

img = img.resize((512,512), Image.LANCZOS)
out = str(Path(__file__).with_name("it-support-icon.png"))
img.save(out, "PNG")
print("saved", out)
