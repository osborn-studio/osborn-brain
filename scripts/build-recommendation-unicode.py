"""Offline reproducible Unicode 15.1 tables. Input is the official UCD.zip, not live data."""
import hashlib,json,sys,zipfile
from pathlib import Path
archive=Path(sys.argv[1]); dest=Path(__file__).resolve().parents[1]/'src/recommendation'
z=zipfile.ZipFile(archive); excluded=set(); ccc={}; decomp={}; compose={}; folds={}; decimal=[]
for line in z.read('DerivedNormalizationProps.txt').decode().splitlines():
 line=line.split('#')[0].strip()
 if not line: continue
 parts=[x.strip() for x in line.split(';')]
 if parts[1]!='Full_Composition_Exclusion':continue
 r=parts[0].split('..');excluded.update(range(int(r[0],16),int(r[-1],16)+1))
for line in z.read('UnicodeData.txt').decode().splitlines():
 f=line.split(';'); cp=int(f[0],16)
 if int(f[3]):ccc[str(cp)]=int(f[3])
 if f[2]=='Nd':decimal.append([cp,cp])
 if f[5]:
  tokens=f[5].split(); compatibility=tokens[0].startswith('<'); d=[int(v,16) for v in tokens if not v.startswith('<')]; decomp[str(cp)]=d
  if not compatibility and len(d)==2 and cp not in excluded:compose[f'{d[0]},{d[1]}']=cp
for line in z.read('CaseFolding.txt').decode().splitlines():
 line=line.split('#')[0].strip()
 if not line:continue
 cp,status,mapping,*_=map(str.strip,line.split(';'))
 if status in ('C','F'): folds[str(int(cp,16))]=[int(x,16) for x in mapping.split()]
ranges={'Latin':[],'Han':[]}
for line in z.read('Scripts.txt').decode().splitlines():
 line=line.split('#')[0].strip()
 if not line:continue
 value,script=map(str.strip,line.split(';'))
 if script in ranges:
  ends=value.split('..');ranges[script].append([int(ends[0],16),int(ends[-1],16)])
for arr in ranges.values():arr.sort()
letters=[];first=None
for line in z.read('UnicodeData.txt').decode().splitlines():
 f=line.split(';');cp=int(f[0],16)
 if not f[2].startswith('L'):continue
 if f[1].endswith(', First>'):first=cp
 elif f[1].endswith(', Last>'):letters.append([first,cp]);first=None
 else:letters.append([cp,cp])
merged=[]
for lo,hi in sorted(letters):
 if merged and lo<=merged[-1][1]+1:merged[-1][1]=max(hi,merged[-1][1])
 else:merged.append([lo,hi])
result={'letters':merged,'unicode_version':'15.1.0','decomp':decomp,'ccc':ccc,'compose':compose,'fold':folds,'latin':ranges['Latin'],'han':ranges['Han'],'decimal':decimal}
(dest/'unicode-data.json').write_text(json.dumps(result,separators=(',',':'))+'\n')
license_url='https://www.unicode.org/license.txt'
(dest/'UNICODE-NOTICE.md').write_text('# Unicode data\n\nGenerated from Unicode UCD 15.1.0. Source: https://www.unicode.org/Public/zipped/15.1.0/UCD.zip\n\nArchive SHA-256: `'+hashlib.sha256(archive.read_bytes()).hexdigest()+'`\n\nRebuild: `python3 scripts/build-recommendation-unicode.py /path/to/UCD.zip`.\n\nLicense: '+license_url+'; the archive ReadMe links the Unicode Terms of Use. A copy of the license is distributed in UNICODE-LICENSE.txt. Runtime uses frozen tables, not host normalization.\n')
print({'table_bytes':(dest/'unicode-data.json').stat().st_size,'archive_sha256':hashlib.sha256(archive.read_bytes()).hexdigest()})
