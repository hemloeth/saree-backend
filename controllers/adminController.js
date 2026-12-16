import Order from "../models/orderModal.js";
import User from "../models/userModal.js";
import Product from "../models/productModal.js";
import asyncHandler from "../utils/asyncHandler.js";
import { escapeRegex } from "../utils/security.js";
import { VALID_STORE_IDS } from "../config/stores.js";
import { reportingScope, amounts, totals, financials, rupees, zone, period } from "../services/adminReporting.js";

const growth = (current = 0, previous = 0) =>
    previous > 0 ? Math.round((current - previous) * 1000 / previous) / 10 : null;

const getDashboardStats = asyncHandler(async (req, res) => {
    const { id, match } = reportingScope(req.query?.storeId);
    const now = new Date();
    const start = period(now,"month").start;
    const prev = period(now,"month",-1).start;
    const group = { $group: { _id:null, ...totals } };
    const customer = { ...match, role:"user" };
    const [rows, customers, added, products, low, out, unmappedOrders, unmappedAccounts] = await Promise.all([
        Order.aggregate([{ $match:match }, ...amounts(), { $facet:{
            all:[group],
            stores:[{ $group:{ _id:"$storeId", ...totals } }],
            current:[{ $match:{ createdAt:{ $gte:start } } },group],
            previous:[{ $match:{ createdAt:{ $gte:prev,$lt:start } } },group],
        } }]),
        User.countDocuments(customer), User.countDocuments({...customer,createdAt:{ $gte:start }}),
        Product.countDocuments(), Product.countDocuments({stock:{ $gt:0,$lte:5 }}),
        Product.countDocuments({stock:{ $lte:0 }}),
        id === "all" ? Order.countDocuments({storeId:{ $nin:VALID_STORE_IDS }}) : 0,
        id === "all" ? User.countDocuments({role:"user",storeId:{ $nin:VALID_STORE_IDS }}) : 0,
    ]);
    const all = rows[0].all[0] || {}, month = rows[0].current[0] || {}, last = rows[0].previous[0] || {};
    const byStore = (id === "all" ? VALID_STORE_IDS : [id]).map(storeId => {
        const row = rows[0].stores.find(item => item._id === storeId) || {};
        return { storeId, sales:row.sales || 0, orders:row.count || 0,
            cancelled:row.cancelled || 0, returned:row.returned || 0, ...financials(row) };
    });
    res.status(200).json({ success:true, storeId:id, stats:{
        byStore,
        revenue:{total:rupees(all.net),thisMonth:rupees(month.net),growth:growth(month.net,last.net)},
        financials:financials(all),
        orders:{total:all.count || 0, active:all.active || 0, sales:all.sales || 0,
            cancelled:all.cancelled || 0, returned:all.returned || 0,
            thisMonth:month.count || 0, growth:growth(month.count,last.count)},
        customers:{total:customers,newThisMonth:added},
        products:{total:products,lowStock:low,outOfStock:out,shared:true},
        unmappedOrders,unmappedAccounts,
    } });
});

function chart(unit, count) {
    return asyncHandler(async (req,res) => {
        const { id, match } = reportingScope(req.query?.storeId);
        const now = new Date();
        const dates = Array.from({length:count},(_,i)=>period(now,unit,i-count+1));
        const monthly = unit === "month";
        const rows = await Order.aggregate([
            { $match:{...match,createdAt:{ $gte:dates[0].start,$lt:period(now,unit,1).start }} },
            ...amounts(),
            { $group:{_id:{ $dateToString:{ date:"$createdAt",format:monthly ? "%Y-%m" : "%Y-%m-%d",timezone:zone }},
                net:{ $sum:"$netPaise" }, sales:{ $sum:"$sale" }} },
        ]);
        const chartData = dates.map(({key,name}) => {
            const row = rows.find(r=>r._id===key);
            const value = rupees(row?.net), sales = row?.sales || 0;
            return monthly ? {key,name,total:value,orders:sales} : {key,name,revenue:value,sales};
        });
        res.status(200).json({success:true,storeId:id,chartData});
    });
}

// Match both sides of the account join, including in the combined view.
// A guest checkout counts in the dashboard but cannot be attributed by email.
const getCustomers = asyncHandler(async (req,res) => {
    const { id, match } = reportingScope(req.query?.storeId);
    const page = Math.max(1, parseInt(req.query.page,10) || 1);
    const limit = Math.min(100,Math.max(1,parseInt(req.query.limit,10) || 20));
    const filter = {...match,role:"user"};
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0,160) : "";
    if (search) filter.$or = ["name","email","phone"].map(k=>({[k]:{ $regex:escapeRegex(search),$options:"i" }}));
    const [result] = await User.aggregate([
        { $match:filter },
        { $sort:{createdAt:-1,_id:-1} },
        { $project:{name:1,email:1,phone:1,storeId:1,createdAt:1} },
        { $lookup:{
            from:Order.collection.name, localField:"_id",foreignField:"user",let:{store:"$storeId"},
            pipeline:[
                { $match:{ isGuest:{ $ne:true },$expr:{ $eq:["$storeId","$$store"] } } },
                ...amounts(),
                { $group:{ _id:null,spent:{ $sum:"$netPaise" },count:{ $sum:1 },
                    sales:{ $sum:"$sale" },latest:{ $max:"$createdAt" }} },
            ],as:"activity",
        } },
        { $set:{ activity:{ $first:"$activity" } } },
        { $set:{ spent:{ $ifNull:["$activity.spent",0] },totalOrders:{ $ifNull:["$activity.count",0] },
            lastOrderDate:{ $ifNull:["$activity.latest",null] },active:{ $gt:[{ $ifNull:["$activity.sales",0] },0] } } },
        { $set:{ vip:{ $and:["$active",{ $gte:["$spent",1000000] }] } } },
        { $facet:{
            customers:[{ $skip:(page-1)*limit },{ $limit:limit }],
            summary:[{ $group:{_id:null,total:{ $sum:1 },spent:{ $sum:"$spent" },
                active:{ $sum:{ $cond:["$active",1,0] } },vip:{ $sum:{ $cond:["$vip",1,0] } }} }],
        } },
    ]);
    const summary = result.summary[0] || {}, total = summary.total || 0;
    const customers = result.customers.map(({activity,active,vip,spent,...user}) => ({
        ...user,totalSpent:rupees(spent),status:vip ? "vip" : active ? "active" : "inactive",
    }));
    res.status(200).json({success:true,storeId:id,customers,
        summary:{total,active:summary.active || 0,vip:summary.vip || 0,totalRevenue:rupees(summary.spent)},
        pagination:{page,limit,totalCount:total,totalPages:Math.max(1,Math.ceil(total/limit))}});
});

const getRecentOrders = asyncHandler(async (req,res) => {
    const { id, match } = reportingScope(req.query?.storeId);
    const orders = await Order.find(match).sort({createdAt:-1,_id:-1}).limit(5)
        .populate("user","name storeId role").select("orderId storeId status pricing.total createdAt user isGuest items.quantity").lean();
    for (const o of orders) {
        if (o.isGuest || o.user?.role !== "user" || o.user?.storeId !== o.storeId) o.user = null;
    }
    res.status(200).json({success:true,storeId:id,orders});
});

export default { getDashboardStats, getRevenueChart:chart("month",12), getSalesChart:chart("day",7), getCustomers, getRecentOrders };
