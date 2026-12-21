# 模组战场制图和验收

只给制作者和 DM。预览包含相邻未揭示房间、真实入口、敌人数量和原文线索，不能作为玩家图片。模组原文/图片的下载是上游环节。本流程从已有的玩家地图、书中 DM 图例、房间矩形和正文开始。引擎不调用在线视觉服务。

## 从书图到规则格

1. 核对每张 DM 图上每方格的尺数，在对应**玩家图**上测原格像素间距 cx/cy 和网格线原点 lx/ly，不要照抄 DM 图像素。再找两处原文已知尺寸的门、廊或楼梯复核；不同分区比例不一致时分图处理。登记 GRIDS 的 feet 和 legend（只用于本地比对），不确定则不签收。程序校验登记值及图像变化，不自动读图例。
2. 规则固定每格 5 尺。原格为 5/10/20 尺时，每轴分别细分 1/2/4 倍；10 尺的 3×2 格对应 6×4 战斗格，像素框不变。先细分再对边界取整，禁止把已换算的像素步距重复除二。超过 40 格的整体战场不签收；局部预览指定原图 window=[x,y,w,h] 和 manual 原因，不冒充全图。
3. 灰度、网格线只估计墙，并不识别水、悬崖或门。另存 build/review/rooms.json，以房间 ID 为键，使用战斗格零基 x/y；rows 每行一个字符串，# 表示屋外，. 表示屋内（含地形）。areas 是不重叠的矩形：kind=door/outside 需 to 指向已知公开出口；object 指障碍，wall 是不通的墙，difficult 为难行。只画实有的门外格，不能为了消警告把水改成廊。遮罩内地形无效。高度可用 ceiling 指定尺数。
4. 地表用 kind=difficult，另带 surface=shallow/deep/pit/lava/slime。浅水、深水、黏液目前按难行；深坑、熔岩阻止地面通行，高飞可越，不遮挡视线。自动落点避开所有 surface。水深、游泳能力、溺水、地形伤害及垂直战斗另判，不会因标注自动扣血。用 board.objects 的 clearedBy + surfaceName 关联清除标志和同名地表；用 obstacle 关联同名固定物件。
5. 每间写 note 说明图文依据，exceptions 按目标 id 说明无法投影的公开特殊出口（竖井、传送等）；暗门不标到公开地形。多层回廊、变形、固定被缚敌人、无法确认地面或入口时，用 manual 写原因。人工保留优先于模拟通过。

## 可重复验收

在工作区根目录运行，使用本机 Node 24 和已安装依赖的 dsh-qqbot 工作树。旧后端不识别 review，必须加载新版后端才有保护。

~~~powershell
node dnd/adventures/<module>/build/merge.mjs --preview tmp/<module>-review
node dnd/adventures/<module>/build/merge.mjs --out tmp/<module>-candidate/<module>
node dnd/adventures/<module>/build/merge.mjs
node dnd/adventures/<module>/build/merge.mjs --check
node --experimental-transform-types dsh-qqbot/scripts/validate-adventures.mjs dnd/adventures --id <module>
~~~

- preview 只输出标注房间的对照图和 report.json。左为玩家底图原始裁剪，右为地形和一次模拟（P 队伍，E 对手）；右图即使画出了人也可能只是草稿。报告列出全部模拟。每个公开地面入口模拟六名中型 PC，依次配房间初始遭遇和每一波已配置刷怪；无遭遇时加两个测试对手。使用游戏实际寻路和阵型，对每一格占地检查重叠、危险地表与边界。部分 SRD 大型怪缺体型时按巡检推荐尺寸做压力测试。这不能证明剧情中的特殊站位正确。
- 双人/双模型复核时，第二份只给原图、原文和同一投影框，不给第一份标注。逐格比较可站集合、物件、危险地表和门，按原图及正文裁决；不能把两份标注的一致率当准确率。检查相邻房的双向投影是否真能对上；程序校验出口关系、门与门外相邻、室内步行连通，不能自动判断旋转后的门是否开放。
- pending 只表示机器检查已过。检查画面与正文后，仅把确实认可的房间 ID 和该房 fingerprint 写入 build/review/accepted.json，切勿整表自动通过。图像、裁剪、比例、房间正文数据、标注、机关或出口改变后，旧签收阻止正式生成；重新预览并核对，或移除对应签收退回草稿。指纹是输入一致性检查，不代表模型或人员身份认证。
- out 将候选合并文件和生成分片写到另一目录，不复制图像。确认候选后再运行无参数合并；check 重算并逐字节验证两份文件，不写入。旧入口 battlemaps.mjs 只更新分片，仍需 merge。不要手工维护生成分片。部署前备份原模组及战役；不要在战斗中替换后端或手绘缓存。
- 模组输出 review=draft 时仍可明确给出 x/y，或核实后由 DM 画 terrain。formation、rank、auto_rest 和 near 不接受草稿，不能用空地形绕过。clear_terrain 会丢掉手绘并回到模组原状态。旧模组无 review 则沿用原行为。缺乏出处的历史手绘图与旧缓存可能无法完全区分，主动复核；已放置角色不会自动挪动。

移植到别的模组时，沿用 scripts/battlemap-scale.mjs、battlemap-review.mjs、battlemap-proof.mjs，在该模组构建器中提供玩家图标定和房间候选；不要照抄其他模组的像素参数、房间号或签收。测试在插件目录运行：npx vitest run --pool=threads src/dnd/battlemap-review.test.ts。
