import {driveCoverId,onlineCover} from './sheets.mjs';

const sample = {isbn:'9789862342503',title:'窗邊的自然課',authors:'示範作者',price:'320',currency:'TWD'};

export function createDemo(window,document) {
  const $ = id => document.getElementById(id);
  const year = new Intl.DateTimeFormat('en',{timeZone:'Asia/Taipei',year:'numeric'}).format(new Date());
  let books = [
    {id:'demo-1',title:'山裡的郵局',price:'350',currency:'TWD',origin:'自購',format:'實體書',readers:['我'],finishedDate:year+'-01-07',notes:'喜歡主角沿著山路送信的那一章。'},
    {id:'demo-2',title:'雨天探險隊',price:'280',currency:'TWD',origin:'圖書館',format:'實體書',readers:['孩子'],finishedDate:year+'-01-05'},
    {id:'demo-3',title:'餐桌上的四季',price:'240',currency:'TWD',origin:'自購',format:'電子書',readers:['我','孩子'],reading:'尚未讀完'}
  ];

  return {
    demo:sample,driveCoverId,onlineCover,
    start({show}) {
      for (const id of ['backup','importBackup','titleMode','photoCoverActions','onlineCoverField']) $(id).hidden = true;
      for (const id of ['tools','recentBooks','journalLedger']) $(id).hidden = false;
      $('camera').textContent = '模擬掃描 ISBN';
      $('logout').textContent = '結束示範';
      $('logout').onclick = () => window.location.assign('/');
      show(books);
    },
    load:() => books,
    save(book) {
      const record = {...book,cover:''};
      books = books.some(item => item.id === record.id)
        ? books.map(item => item.id === record.id ? record : item)
        : [record,...books];
      return record;
    },
    remove(book) {
      books = books.filter(item => item.id !== book.id);
    }
  };
}
