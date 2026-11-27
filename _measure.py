from PIL import Image
im = Image.open(r"D:\app\Jws\artifacts\desktop\codex-reference.png").convert("RGB")
w,h = im.size
print("size", w, h)
def row(y, x0=0, x1=None):
    x1 = x1 or w
    prev=None; out=[]
    for x in range(x0,x1):
        p = im.getpixel((x,y))
        if p != prev:
            out.append((x,p)); prev=p
    return out
print("row y=8 :", row(8)[:12])
print("row y=300:", row(300)[:14])
print("row y=900:", row(900)[:14])
# vertical transitions along x=1200 at several y
prev=None
for y in range(0,h):
    p = im.getpixel((1200,y))
    if p!=prev:
        print("x1200 y",y,p); prev=p
