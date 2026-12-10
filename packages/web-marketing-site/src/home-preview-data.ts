import type { SiteLocale } from './locale.tsx'

export type HomeUseCasePreview = {
  slug: string
  index: string
  title: string
  summary: string
  roleLabels: readonly string[]
  blocks: readonly string[]
  roles: ReadonlyArray<{
    id: string
    role: string
    pageTitle: string
    summary: string
    customPlugins: ReadonlyArray<{ name: string }>
  }>
}

export type HomeComparePreview = {
  slug: string
  category: string
  title: string
}

export type HomePostPreview = {
  slug: string
  date: string
  title: string
  summary: string
  minutes: number
}

/** 首页轻量摘要索引：避免首页静态导入 480+ KB 博客正文、对比详情与行业交互演示代码。 */
export const HOME_USE_CASES: Record<SiteLocale, readonly HomeUseCasePreview[]> = {
  "en": [
    {
      "slug": "tech",
      "index": "01",
      "title": "Tech & Software",
      "summary": "Unify specifications, clickable prototypes, diagnostic terminals, and structured tracking tables inside role-specific pages—eliminating constant context switching.",
      "roleLabels": [
        "Product Manager",
        "Software Engineer",
        "Product Designer",
        "Indie Developer"
      ],
      "blocks": [
        "HTML",
        "Excalidraw whiteboard",
        "Page terminal",
        "Code runner",
        "Tables"
      ],
      "roles": [
        {
          "id": "pm",
          "role": "Product Manager",
          "pageTitle": "v2.4 Checkout Redesign · PRD & Prototype Review",
          "summary": "Keep requirements, flowcharts, clickable HTML prototypes, and stakeholder sign-off on one page—present full-screen and track follow-ups in place.",
          "customPlugins": [
            {
              "name": "Option Voting & Review Card"
            },
            {
              "name": "Launch & Telemetry Checklist"
            }
          ]
        },
        {
          "id": "engineer",
          "role": "Software Engineer",
          "pageTitle": "Order Timeout Triage · Executable Runbook",
          "summary": "Combine architecture diagrams, diagnostic scripts, a live terminal, and rollback checklists so on-call engineers run checks straight from the doc.",
          "customPlugins": [
            {
              "name": "API Health & Probe Card"
            },
            {
              "name": "Release & Rollback Checklist"
            }
          ]
        }
      ]
    },
    {
      "slug": "education",
      "index": "02",
      "title": "Education & Coaching",
      "summary": "Whether running technical interview coaching, interactive courses, or corporate training, combine notes, whiteboards, live code, and quizzes in one shareable page.",
      "roleLabels": [
        "Tech & Career Mentor",
        "University & K12 Teacher",
        "Course Creator",
        "Corporate Trainer"
      ],
      "blocks": [
        "Excalidraw whiteboard",
        "Coding challenge",
        "Code runner",
        "HTML",
        "Table"
      ],
      "roles": [
        {
          "id": "mentor",
          "role": "Tech & Career Mentor",
          "pageTitle": "Week 4 · Trees & Dynamic Programming Coaching",
          "summary": "Combine whiteboard explanations, coding challenges, a live code runner, and an offer comparison matrix in one page delivered to students.",
          "customPlugins": [
            {
              "name": "Topic Mastery Tracker"
            },
            {
              "name": "Mock Interview Scorecard"
            }
          ]
        },
        {
          "id": "teacher",
          "role": "Teacher & Instructor",
          "pageTitle": "Lecture 3 · Compounding & Discounted Cash Flow",
          "summary": "Embed interactive visualizations and self-check quizzes directly inside lesson notes so students grasp abstract principles hands-on.",
          "customPlugins": [
            {
              "name": "Self-Grading Quiz Card"
            },
            {
              "name": "Concept Flashcards"
            }
          ]
        }
      ]
    },
    {
      "slug": "media",
      "index": "03",
      "title": "Media & Marketing",
      "summary": "From video production rooms to launch campaign hubs, keep scripts, timeline previews, thumbnail tests, and budget calculators synchronized on one page.",
      "roleLabels": [
        "Video Creator & Producer",
        "Content Ops",
        "Brand Marketing",
        "Growth Team"
      ],
      "blocks": [
        "Video editor",
        "Excalidraw whiteboard",
        "HTML",
        "Table"
      ],
      "roles": [
        {
          "id": "creator",
          "role": "Video Creator & Producer",
          "pageTitle": "EP.18 Deep Review · Script to Rough Cut Room",
          "summary": "Keep ideas, storyboards, voiceover scripts, timeline rough cuts, and multi-platform title comparisons aligned on one page.",
          "customPlugins": [
            {
              "name": "Voiceover Pacing Estimator"
            },
            {
              "name": "Thumbnail & Title Preview Card"
            }
          ]
        },
        {
          "id": "marketing",
          "role": "Brand & Campaign Manager",
          "pageTitle": "Spring Launch · Campaign Hub & Budget Planner",
          "summary": "Combine launch timelines, live channel budget calculators, asset checklists, and landing previews on one page.",
          "customPlugins": [
            {
              "name": "Channel Budget Calculator"
            },
            {
              "name": "Asset Delivery Tracker"
            }
          ]
        }
      ]
    },
    {
      "slug": "consulting",
      "index": "04",
      "title": "Consulting & Professional Services",
      "summary": "For consultants, agencies, and legal teams—upgrade static PDF proposals into interactive client portals with live pricing calculators and sign-off checklists.",
      "roleLabels": [
        "Management Consultant",
        "Design & Dev Agency",
        "Legal Counsel",
        "Independent Advisor"
      ],
      "blocks": [
        "Table",
        "HTML",
        "Table of contents",
        "Browser"
      ],
      "roles": [
        {
          "id": "consultant",
          "role": "Consultant & Agency Lead",
          "pageTitle": "Digital Transformation · Client Proposal & Quote Portal",
          "summary": "Combine proposal scope, an interactive pricing calculator, milestones, and onboarding checklists on one page—delivering like custom software.",
          "customPlugins": [
            {
              "name": "Interactive Quote & ROI Calculator"
            },
            {
              "name": "Milestone & Asset Checklist"
            }
          ]
        },
        {
          "id": "legal",
          "role": "Legal Counsel",
          "pageTitle": "Series A SPA · Clause Risk Review & Redline Log",
          "summary": "Turn dense legal redlines into structured risk tiers and negotiation summaries on one secure page.",
          "customPlugins": [
            {
              "name": "Clause Risk Matrix"
            },
            {
              "name": "Closing Conditions Tracker"
            }
          ]
        }
      ]
    },
    {
      "slug": "ecommerce",
      "index": "05",
      "title": "E-Commerce & Retail",
      "summary": "Bring SKU margin calculators, competitor price tracking, and creator campaign briefs onto one page—replacing tangled spreadsheets during peak seasons.",
      "roleLabels": [
        "Merchandising Lead",
        "Influencer Manager",
        "Campaign PM",
        "Brand Founder"
      ],
      "blocks": [
        "Table",
        "HTML",
        "Excalidraw whiteboard",
        "Browser"
      ],
      "roles": [
        {
          "id": "merchandising",
          "role": "Merchandising & Product Ops",
          "pageTitle": "Winter Launch · SKU Scoring & Margin Planner",
          "summary": "Place unit economics, break-even ROAS, and competitor review analysis on one page to finalize pricing during product reviews.",
          "customPlugins": [
            {
              "name": "Unit Economics & Break-Even ROAS Block"
            },
            {
              "name": "Competitor Review Miner"
            }
          ]
        },
        {
          "id": "influencer",
          "role": "Influencer & Partnerships",
          "pageTitle": "Holiday Campaign · One-Page Creator Brief",
          "summary": "Package key selling points, required shots, compliance rules, and shipping confirmation into one clean link for creators.",
          "customPlugins": [
            {
              "name": "Shot List & Compliance Checklist"
            },
            {
              "name": "Sample & Schedule Sign-off"
            }
          ]
        }
      ]
    },
    {
      "slug": "finance",
      "index": "06",
      "title": "Finance & Investment Research",
      "summary": "Keep research filings, valuation sensitivity matrices, diligence checklists, and committee trails in one local-first workspace where findings compound over time.",
      "roleLabels": [
        "Equity & Industry Analyst",
        "Investment Manager",
        "FP&A Lead"
      ],
      "blocks": [
        "Browser",
        "Table",
        "Excalidraw whiteboard",
        "HTML"
      ],
      "roles": [
        {
          "id": "investor",
          "role": "Investment Manager & Analyst",
          "pageTitle": "AI Infrastructure · Deal Diligence & Valuation Memo",
          "summary": "Combine financial metrics, exit sensitivity scenarios, competitive benchmarks, and source citations on one auditable page.",
          "customPlugins": [
            {
              "name": "Valuation Sensitivity Matrix"
            },
            {
              "name": "Diligence Evidence Tracker"
            }
          ]
        },
        {
          "id": "fpna",
          "role": "FP&A & Finance Lead",
          "pageTitle": "Q4 Operating Review & Next-Quarter Budget Simulator",
          "summary": "Combine revenue breakdowns, variance notes, and an interactive hiring and spend simulator for executive reviews.",
          "customPlugins": [
            {
              "name": "Hiring & Runway Simulator"
            },
            {
              "name": "Variance Attribution Table"
            }
          ]
        }
      ]
    }
  ],
  "zh": [
    {
      "slug": "tech",
      "index": "01",
      "title": "科技与互联网",
      "summary": "将需求文档、可交互原型、排障终端与结构化进度表整合进不同角色的专属页面，减少研发、产品与设计在多套工具间的上下文切换。",
      "roleLabels": [
        "产品经理",
        "研发工程师",
        "交互设计师",
        "独立开发者"
      ],
      "blocks": [
        "HTML",
        "Excalidraw 画板",
        "页面终端",
        "代码运行块",
        "表格"
      ],
      "roles": [
        {
          "id": "pm",
          "role": "产品经理",
          "pageTitle": "v2.4 结账页改版 · PRD 与原型评审",
          "summary": "将需求说明、业务流程图、可交互 HTML 原型与评审意见集中于同一页面，评审会可直接全屏演示并同步记录跟进项。",
          "customPlugins": [
            {
              "name": "方案投票与评审意见卡"
            },
            {
              "name": "上线埋点验收清单"
            }
          ]
        },
        {
          "id": "engineer",
          "role": "研发工程师",
          "pageTitle": "订单超时排查 · 可执行排障手册",
          "summary": "将系统架构图、诊断脚本、交互终端与接口检查卡片整合于一页，响应线上故障时可直接运行诊断命令并记录结论。",
          "customPlugins": [
            {
              "name": "API 健康检查与联调卡"
            },
            {
              "name": "发布与回滚核对单"
            }
          ]
        }
      ]
    },
    {
      "slug": "education",
      "index": "02",
      "title": "教育、培训与知识服务",
      "summary": "涵盖技术面试辅导、互动式课件与企业内训，将讲义、白板、代码运行与随堂测验组合于一页，分享链接即可直接学习与练习。",
      "roleLabels": [
        "技术/求职导师",
        "高校与 K12 教师",
        "知识专栏作者",
        "企业内训师"
      ],
      "blocks": [
        "Excalidraw 画板",
        "算法题卡片",
        "代码运行块",
        "HTML",
        "表格"
      ],
      "roles": [
        {
          "id": "mentor",
          "role": "技术 / 求职导师",
          "pageTitle": "第 4 周 · 树与动态规划面试辅导",
          "summary": "将思路白板、算法题卡、在线代码运行与 Offer 对比表整合在同一页面，作为完整的辅导方案交付给学员。",
          "customPlugins": [
            {
              "name": "刷题进度与薄弱项统计"
            },
            {
              "name": "模拟面试倒计时评分卡"
            }
          ]
        },
        {
          "id": "teacher",
          "role": "教师 / 课程讲师",
          "pageTitle": "第 3 讲 · 复利曲线与现金流折现",
          "summary": "在图文讲义中直接嵌入可视化原理演示与随堂自测卡，帮助学生通过交互理解抽象概念，无需依赖昂贵的网校平台。",
          "customPlugins": [
            {
              "name": "随堂测验与解析卡"
            },
            {
              "name": "知识点抽认卡"
            }
          ]
        }
      ]
    },
    {
      "slug": "media",
      "index": "03",
      "title": "媒体、内容与品牌营销",
      "summary": "覆盖视频制作、分镜脚本与品牌活动统筹，将素材、时间线预览、封面对比与预算测算集中在一页，让创作者、后期与合作方高效对齐。",
      "roleLabels": [
        "视频编导 / 创作者",
        "内容运营",
        "品牌市场",
        "增长投放"
      ],
      "blocks": [
        "视频编排",
        "Excalidraw 画板",
        "HTML",
        "表格"
      ],
      "roles": [
        {
          "id": "creator",
          "role": "视频编导 / 创作者",
          "pageTitle": "EP.18 深度评测 · 从脚本到粗剪制作间",
          "summary": "将选题思路、分镜画板、口播稿、时间线粗剪预览与多平台封面对比收拢于一页，版本修改实时同步。",
          "customPlugins": [
            {
              "name": "口播提词与时长估算器"
            },
            {
              "name": "多平台封面标题预览卡"
            }
          ]
        },
        {
          "id": "marketing",
          "role": "品牌市场 / 活动运营",
          "pageTitle": "春季发布会 · 活动统筹与预算页",
          "summary": "将活动排期、渠道预算实时测算器、物料清单与落地页预览整合于一页，跨部门同步清晰高效。",
          "customPlugins": [
            {
              "name": "渠道预算分配测算器"
            },
            {
              "name": "物料交付追踪清单"
            }
          ]
        }
      ]
    },
    {
      "slug": "consulting",
      "index": "04",
      "title": "专业服务与企业交付",
      "summary": "面向咨询顾问、设计开发外包团队与律师法务，将静态方案文档升级为可交互测算、可核对进度的客户专属交付门户。",
      "roleLabels": [
        "咨询顾问",
        "设计/开发代理团队",
        "律师与法务",
        "独立服务者"
      ],
      "blocks": [
        "表格",
        "HTML",
        "页面目录",
        "浏览器"
      ],
      "roles": [
        {
          "id": "consultant",
          "role": "咨询顾问 / 代理团队",
          "pageTitle": "企业数字化升级 · 客户方案与报价门户",
          "summary": "将方案说明、交互式报价计算器、阶段里程碑与资料清单整合于一页，以定制化软件的体验交付专业服务。",
          "customPlugins": [
            {
              "name": "交互式报价与 ROI 计算器"
            },
            {
              "name": "里程碑验收与资料清单"
            }
          ]
        },
        {
          "id": "legal",
          "role": "律师 / 企业法务",
          "pageTitle": "A 轮融资协议 · 条款审查与风险清单",
          "summary": "将协议修订要点、风险分级对比与待协商清单集中在一页，帮助创始团队与投资方高效聚焦核心谈判条款。",
          "customPlugins": [
            {
              "name": "条款风险分级对比表"
            },
            {
              "name": "交割先决条件追踪单"
            }
          ]
        }
      ]
    },
    {
      "slug": "ecommerce",
      "index": "05",
      "title": "电商、零售与消费品牌",
      "summary": "将 SKU 选品毛利测算、竞品价格追踪与达人合作 Brief 整合在同一页面，帮助商品运营与品牌推广团队高效协同决策。",
      "roleLabels": [
        "选品与商品运营",
        "达人媒介",
        "大促项目经理",
        "品牌主理人"
      ],
      "blocks": [
        "表格",
        "HTML",
        "Excalidraw 画板",
        "浏览器"
      ],
      "roles": [
        {
          "id": "merchandising",
          "role": "选品与商品运营",
          "pageTitle": "冬季新品 · SKU 选品评估与毛利测算页",
          "summary": "将供应链成本、退货损耗、保本 ROI 测算与竞品差评拆解集中于一页，选品会议可直接调整参数完成定价决策。",
          "customPlugins": [
            {
              "name": "SKU 毛利与盈亏平衡测算器"
            },
            {
              "name": "竞品卖点与差评拆解表"
            }
          ]
        },
        {
          "id": "influencer",
          "role": "达人媒介 / 品牌推广",
          "pageTitle": "双十二达人合作 · 一页式 Brief 与寄样确认",
          "summary": "将产品核心卖点、必拍画面、合规禁用词与寄样档期确认单打包为单页链接，替代零散的文档与聊天说明。",
          "customPlugins": [
            {
              "name": "拍摄要点与合规核对卡"
            },
            {
              "name": "寄样规格与档期确认单"
            }
          ]
        }
      ]
    },
    {
      "slug": "finance",
      "index": "06",
      "title": "金融、投资与行业研究",
      "summary": "将研报资料、估值敏感性测算、竞品对比矩阵与投委决策留痕汇集在同一研究空间，数据支持本地存储，让研究结论持续沉淀并可随时追问。",
      "roleLabels": [
        "行业研究员",
        "投资经理",
        "经营与财务分析"
      ],
      "blocks": [
        "浏览器",
        "表格",
        "Excalidraw 画板",
        "HTML"
      ],
      "roles": [
        {
          "id": "investor",
          "role": "投资经理 / 行业研究员",
          "pageTitle": "AI 基础设施赛道 · 项目尽调与估值页",
          "summary": "将项目概况、估值敏感性情景、竞品矩阵与尽调清单集中于一页，投委会讨论时可随时调整假设并核查原始出处。",
          "customPlugins": [
            {
              "name": "估值敏感性交互测算块"
            },
            {
              "name": "尽调资料核验清单"
            }
          ]
        },
        {
          "id": "fpna",
          "role": "财务 / 经营分析",
          "pageTitle": "Q4 经营复盘与下季度预算模拟页",
          "summary": "将收入拆解、费用核对与新增投入模拟器整合在同一页面，管理层会议中可实时评估不同预算方案对现金跑道的影响。",
          "customPlugins": [
            {
              "name": "招聘与现金流跑道模拟器"
            },
            {
              "name": "预算偏差归因表"
            }
          ]
        }
      ]
    }
  ]
}

export const HOME_COMPARE_SUMMARIES: Record<SiteLocale, readonly HomeComparePreview[]> = {
  "en": [
    {
      "slug": "vs-linux",
      "category": "Infrastructure",
      "title": "BIU vs Linux"
    },
    {
      "slug": "vs-k8s",
      "category": "Infrastructure",
      "title": "BIU vs Kubernetes"
    },
    {
      "slug": "vs-office",
      "category": "Document Management",
      "title": "BIU vs Office"
    },
    {
      "slug": "vs-notion",
      "category": "Document Management",
      "title": "BIU vs Notion"
    },
    {
      "slug": "vs-airtable",
      "category": "App Building",
      "title": "BIU vs Airtable"
    },
    {
      "slug": "vs-retool",
      "category": "App Building",
      "title": "BIU vs Retool"
    },
    {
      "slug": "vs-supabase",
      "category": "App Building",
      "title": "BIU vs Supabase"
    },
    {
      "slug": "vs-cursor",
      "category": "Coding Harness",
      "title": "BIU vs Cursor"
    },
    {
      "slug": "vs-dsh",
      "category": "Coding Harness",
      "title": "BIU vs DeepSeek Harness"
    },
    {
      "slug": "vs-pi",
      "category": "Coding Harness",
      "title": "BIU vs Pi"
    },
    {
      "slug": "vs-chatgpt",
      "category": "General Assistants",
      "title": "BIU vs ChatGPT"
    },
    {
      "slug": "vs-claude",
      "category": "General Assistants",
      "title": "BIU vs Claude"
    },
    {
      "slug": "vs-obsidian",
      "category": "Document Management",
      "title": "BIU vs Obsidian"
    },
    {
      "slug": "vs-app-stores",
      "category": "Software Distribution",
      "title": "BIU vs App Store / Google Play"
    },
    {
      "slug": "vs-mini-programs",
      "category": "Software Distribution",
      "title": "BIU vs WeChat Mini Programs"
    },
    {
      "slug": "vs-github",
      "category": "Software Derivation",
      "title": "BIU vs GitHub"
    }
  ],
  "zh": [
    {
      "slug": "vs-linux",
      "category": "基础设施",
      "title": "BIU vs Linux"
    },
    {
      "slug": "vs-k8s",
      "category": "基础设施",
      "title": "BIU vs Kubernetes"
    },
    {
      "slug": "vs-office",
      "category": "文档管理",
      "title": "BIU vs Office"
    },
    {
      "slug": "vs-notion",
      "category": "文档管理",
      "title": "BIU vs Notion"
    },
    {
      "slug": "vs-airtable",
      "category": "应用搭建",
      "title": "BIU vs Airtable"
    },
    {
      "slug": "vs-retool",
      "category": "应用搭建",
      "title": "BIU vs Retool"
    },
    {
      "slug": "vs-supabase",
      "category": "应用搭建",
      "title": "BIU vs Supabase"
    },
    {
      "slug": "vs-cursor",
      "category": "编码 Harness",
      "title": "BIU vs Cursor"
    },
    {
      "slug": "vs-dsh",
      "category": "编码 Harness",
      "title": "BIU vs DeepSeek Harness"
    },
    {
      "slug": "vs-pi",
      "category": "编码 Harness",
      "title": "BIU vs Pi"
    },
    {
      "slug": "vs-chatgpt",
      "category": "通用助手",
      "title": "BIU vs ChatGPT"
    },
    {
      "slug": "vs-claude",
      "category": "通用助手",
      "title": "BIU vs Claude"
    },
    {
      "slug": "vs-obsidian",
      "category": "文档管理",
      "title": "BIU vs Obsidian"
    },
    {
      "slug": "vs-app-stores",
      "category": "软件分发",
      "title": "BIU vs App Store / Google Play"
    },
    {
      "slug": "vs-mini-programs",
      "category": "软件分发",
      "title": "BIU vs 微信小程序 / Mini Programs"
    },
    {
      "slug": "vs-github",
      "category": "软件衍生",
      "title": "BIU vs GitHub"
    }
  ]
}

export const HOME_TOP_POSTS: Record<SiteLocale, readonly HomePostPreview[]> = {
  "en": [
    {
      "slug": "after-code-goes-to-zero",
      "date": "2026-11-24",
      "title": "After Code Goes to Zero: Why “Everyone Can Build Software” Is a Collaboration Illusion",
      "summary": "When the marginal cost of generating code approaches zero, the bottleneck shifts from writing software to collaborating across it. Drawing on Conway’s Law, the shipping container standard, and Elon Musk’s five-step algorithm, this essay explains why personal AI apps without shared contracts create an O(N²) Tower of Babel, why structure is a social contract, and why automation is always the last step.",
      "minutes": 7
    },
    {
      "slug": "five-trillion-dollar-markets",
      "date": "2026-11-23",
      "title": "Five Verbs, Five Trillion-Dollar Markets",
      "summary": "Build ($1.47T), Store ($1.49T), Compose ($2.6–4.4T), Distribute ($1.3T), and Derive ($8.8T): why each verb in BIU’s mission names a separate trillion-dollar industry—and why agents force all five to converge inside the page.",
      "minutes": 7
    }
  ],
  "zh": [
    {
      "slug": "after-code-goes-to-zero",
      "date": "2026-11-24",
      "title": "代码归零之后：为什么「人人都能写软件」是一个协作幻觉？",
      "summary": "当生成代码的边际成本趋近于零，软件真正的瓶颈不再是「能不能写出来」，而是「写出来之后如何协作」。从康威定律、集装箱标准到马斯克的五步工作法，拆解为什么无结构的个人软件只会制造 O(N²) 的巴别塔，为什么结构化本质上是协作中认定的契约，以及为什么自动化永远是最后一步。",
      "minutes": 11
    },
    {
      "slug": "five-trillion-dollar-markets",
      "date": "2026-11-23",
      "title": "五个动词，五个万亿美元市场",
      "summary": "构建（1.47 万亿）、存储（1.49 万亿）、组合（2.6–4.4 万亿）、分发（1.3 万亿）与衍生（8.8 万亿）：为什么 BIU 使命里的每一个动词都对应一座独立的万亿美元产业，以及智能体为何正倒逼这五个市场在「页面」里合流。",
      "minutes": 9
    }
  ]
}
